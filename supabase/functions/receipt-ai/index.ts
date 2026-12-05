// Edge Function: receipt-ai
// Lê a FOTO de um comprovante (ou o TEXTO da página da SEFAZ, quando o leitor automático
// não reconhece o layout do estado) com o Gemini e devolve os dados estruturados.
// NÃO grava nada no estoque: o app cria um rascunho e o usuário revisa e confirma.
//
// Secrets necessários (Edge Functions → Secrets):
//   GEMINI_API_KEY   chave do Google AI Studio (https://aistudio.google.com/apikey)
//   GEMINI_MODEL     opcional (padrão: gemini-3.8-flash; se indisponível, tenta gemini-flash-latest)
// SUPABASE_URL e SUPABASE_ANON_KEY já são fornecidos automaticamente.
//
// Publicação: deixe "Verify JWT" DESLIGADO — a função valida a sessão por conta própria
// (o verificador do painel não aceita as chaves de assinatura novas do Supabase).
// Segurança: o arquivo é lido com o token do PRÓPRIO usuário, então o RLS do
// Storage garante que só membros da família acessam a imagem.
//
// Deploy pelo painel: Edge Functions → Deploy a new function → "receipt-ai" → cole este arquivo.

import { createClient } from 'jsr:@supabase/supabase-js@2'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-retry-count, traceparent, tracestate, baggage',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
}

const PROMPT = `Você lê cupons fiscais brasileiros (NFC-e / cupom de supermercado) — foto do cupom impresso ou print (captura de tela) da página de consulta da NFC-e no site da SEFAZ.
Extraia SOMENTE o que está impresso na imagem. Regras:
- Não invente produtos, quantidades ou valores. Se algo estiver ilegível, use null.
- Uma entrada por linha de produto, na ordem do cupom. Ignore linhas de troco, pagamento e tributos.
- description: exatamente como impresso (pode estar abreviado).
- quantity: número (use ponto decimal). unit: UN, KG, L, PCT etc.
- unit_price e total: valores da linha. discount: desconto da linha, se houver, senão 0.
- ean: código de barras de 8 a 14 dígitos se aparecer na linha, senão null.
- purchased_at: data/hora da emissão em ISO 8601 com fuso -03:00, se visível. No cupom brasileiro a data é DIA/MÊS/ANO: "05/12/26 10:35" = 2026-12-05T10:35:00-03:00 (5 de dezembro), nunca 12 de maio.
- access_key: chave de acesso de 44 dígitos (somente dígitos), se visível.
- store_cnpj: somente dígitos.
- unreadable: true se a imagem não for um comprovante ou estiver ilegível.`

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    unreadable: { type: 'BOOLEAN' },
    store_name: { type: 'STRING', nullable: true },
    store_cnpj: { type: 'STRING', nullable: true },
    purchased_at: { type: 'STRING', nullable: true },
    access_key: { type: 'STRING', nullable: true },
    total: { type: 'NUMBER', nullable: true },
    discount: { type: 'NUMBER', nullable: true },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          description: { type: 'STRING' },
          ean: { type: 'STRING', nullable: true },
          quantity: { type: 'NUMBER', nullable: true },
          unit: { type: 'STRING', nullable: true },
          unit_price: { type: 'NUMBER', nullable: true },
          discount: { type: 'NUMBER', nullable: true },
          total: { type: 'NUMBER', nullable: true },
        },
        required: ['description'],
      },
    },
  },
  required: ['unreadable', 'items'],
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  return btoa(binary)
}

/**
 * Corrige data com dia e mês trocados (cupom BR é DD/MM/AA). Usa o ano/mês da chave de
 * acesso (posições 3–6 = AAMM) quando houver; senão escolhe a versão que cai nos últimos
 * 6 meses (uma compra registrada agora não é de meses no futuro nem muito no passado).
 */
function fixPurchaseDate(iso: string | null, accessKey: string): string | null {
  if (!iso || Number.isNaN(Date.parse(iso))) return null
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})(.*)$/)
  if (!m) return iso
  const [, y, mo, d, rest] = m as unknown as [string, string, string, string, string]
  const swapped = Number(d) <= 12 && d !== mo ? `${y}-${d}-${mo}${rest}` : null
  const candidates = [iso, swapped].filter((c): c is string => !!c && !Number.isNaN(Date.parse(c)))
  if (accessKey.length === 44) {
    const keyYear = `20${accessKey.slice(2, 4)}`
    const keyMonth = accessKey.slice(4, 6)
    const byKey = candidates.find((c) => c.slice(0, 4) === keyYear && c.slice(5, 7) === keyMonth)
    if (byKey) return byKey
  }
  const now = Date.now()
  const recent = (c: string) => {
    const t = Date.parse(c)
    return t <= now + 2 * 86_400_000 && t >= now - 183 * 86_400_000
  }
  if (recent(iso)) return iso
  return candidates.find(recent) ?? iso
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const digits = (v: unknown) => (typeof v === 'string' ? v.replace(/\D/g, '') : '')

// Texto JSON da resposta: junta as partes (ignora "pensamentos") e tira cercas ```json.
function extractJson(out: Record<string, unknown> | null): { text: string | null; finish: string } {
  const cand = (out?.candidates as Record<string, unknown>[] | undefined)?.[0]
  const parts = ((cand?.content as Record<string, unknown> | undefined)?.parts as Record<string, unknown>[] | undefined) ?? []
  const text = parts
    .filter((p) => typeof p.text === 'string' && !p.thought)
    .map((p) => p.text as string)
    .join('')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
  const finish = String(cand?.finishReason ?? (out?.promptFeedback as Record<string, unknown> | undefined)?.blockReason ?? '')
  return { text: text || null, finish }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Chama o Gemini com novas tentativas e modelos alternativos. Devolve o objeto JSON já
// interpretado ou um erro amigável. Resposta cortada/inválida também passa ao próximo modelo.
async function callGemini(
  apiKey: string,
  models: string[],
  body: unknown,
): Promise<{ data: Record<string, unknown>; model: string } | { error: string; status: number }> {
  let last: { error: string; status: number } = { error: 'O serviço de IA não respondeu. Tente novamente em instantes.', status: 502 }
  const started = Date.now()
  for (const model of models) {
    // Sobrecarga (503/500) ou limite (429): espera crescente (1,5 s, 4 s) e tenta de novo; depois o próximo modelo.
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (Date.now() - started > 110_000) return last // margem para o limite de tempo da função
      let res: Response
      try {
        res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(body),
        })
      } catch {
        last = { error: 'Não foi possível conectar ao Gemini. Tente novamente em instantes.', status: 502 }
        await sleep(1500)
        continue
      }
      if (res.ok) {
        const out = (await res.json().catch(() => null)) as Record<string, unknown> | null
        const { text, finish } = extractJson(out)
        if (text) {
          try {
            return { data: JSON.parse(text), model }
          } catch {
            console.error('Gemini JSON inválido', model, finish, text.slice(0, 300))
            last = {
              error:
                finish === 'MAX_TOKENS'
                  ? 'O cupom é longo demais para uma leitura só. Tente fotografar em duas partes.'
                  : 'Não foi possível interpretar a resposta da IA. Tente de novo.',
              status: 502,
            }
            break // tenta o próximo modelo
          }
        }
        console.error('Gemini sem texto', model, finish)
        if (/SAFETY|PROHIBITED|BLOCK/i.test(finish)) return { error: `O Gemini recusou a imagem (${finish}).`, status: 422 }
        last = { error: `O Gemini não devolveu resultado (${finish || 'resposta vazia'}). Tente de novo.`, status: 502 }
        break
      }
      const raw = await res.text()
      console.error('Gemini error', model, res.status, raw.slice(0, 500))
      let msg = ''
      try {
        msg = JSON.parse(raw)?.error?.message ?? ''
      } catch {
        msg = raw.slice(0, 200)
      }
      // Modelo inexistente/indisponível: tenta o próximo da lista.
      if (res.status === 404 || /not found|not supported for generateContent|is not available/i.test(msg)) {
        last = { error: `Modelo do Gemini indisponível (${model}).`, status: 502 }
        break
      }
      if (res.status === 503 || res.status === 500 || res.status === 429 || /high demand|overloaded|UNAVAILABLE|RESOURCE_EXHAUSTED/i.test(msg)) {
        last = {
          error:
            res.status === 429 && /quota|RESOURCE_EXHAUSTED/i.test(msg)
              ? 'A cota diária gratuita do Gemini acabou. Tente amanhã ou ative o faturamento da chave no Google AI Studio.'
              : 'O Gemini está sobrecarregado no momento. Aguarde alguns minutos e tente de novo.',
          status: 503,
        }
        if (attempt < 3) await sleep(attempt === 1 ? 1500 : 4000)
        continue
      }
      if (/API key not valid|API_KEY_INVALID/i.test(msg)) return { error: 'Chave do Gemini inválida. Confira o secret GEMINI_API_KEY no Supabase.', status: 502 }
      if (res.status === 403) return { error: `A chave do Gemini não tem permissão: ${msg.slice(0, 160)}`, status: 502 }
      if (/location is not supported/i.test(msg)) return { error: 'O Gemini não está disponível na região do servidor do Supabase.', status: 502 }
      if (res.status === 400 && /image|inline_data|mime/i.test(msg)) return { error: `O Gemini não aceitou a imagem: ${msg.slice(0, 160)}`, status: 422 }
      last = { error: `O Gemini recusou a análise (${res.status}): ${msg.slice(0, 200) || 'sem detalhes'}`, status: 502 }
      break
    }
  }
  return last
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return json({ error: 'Método não permitido' }, 405)

  const auth = req.headers.get('authorization')
  if (!auth) return json({ error: 'Não autenticado' }, 401)

  const apiKey = Deno.env.get('GEMINI_API_KEY')
  if (!apiKey) return json({ error: 'Leitura por foto ainda não configurada (falta GEMINI_API_KEY).' }, 503)
  const models = [
    ...new Set([Deno.env.get('GEMINI_MODEL'), 'gemini-3.8-flash', 'gemini-flash-latest', 'gemini-flash-lite-latest'].filter((m): m is string => !!m)),
  ]

  // Dois modos: { file_id } = foto do cupom no Storage; { text } = texto da página da
  // SEFAZ (QR Code da NFC-e) quando o leitor automático não reconhece o layout do estado.
  let fileId = ''
  let pageText = ''
  try {
    const body = await req.json()
    fileId = String(body?.file_id ?? '')
    pageText = typeof body?.text === 'string' ? body.text.slice(0, 60_000) : ''
  } catch {
    return json({ error: 'Requisição inválida' }, 400)
  }
  if (!pageText && !/^[0-9a-f-]{36}$/i.test(fileId)) return json({ error: 'Arquivo inválido' }, 400)

  // Cliente com o token do usuário: RLS decide o que ele pode ler.
  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, (Deno.env.get('SUPABASE_ANON_KEY') ?? Deno.env.get('SUPABASE_PUBLISHABLE_KEY'))!, {
    global: { headers: { Authorization: auth } },
  })
  // Valida a sessão aqui (funciona com as chaves novas do Supabase; deixe "Verify JWT" desligado).
  const { data: userData, error: userErr } = await supabase.auth.getUser(auth.replace(/^Bearer\s+/i, ''))
  if (userErr || !userData?.user) return json({ error: 'Sessão inválida. Entre novamente no app.' }, 401)

  let parts: Record<string, unknown>[]
  if (pageText) {
    if (pageText.trim().length < 80) return json({ error: 'A página da SEFAZ veio vazia.' }, 422)
    parts = [
      {
        text:
          PROMPT +
          '\n\nA entrada abaixo NÃO é uma imagem: é o TEXTO da página pública de consulta da NFC-e no portal da SEFAZ. ' +
          'Extraia os mesmos campos a partir desse texto. Se não houver itens de produto, use unreadable = true.\n\n---\n' +
          pageText,
      },
    ]
  } else {
    const { data: file, error: fileErr } = await supabase
      .from('purchase_files')
      .select('storage_path, mime_type, size_bytes')
      .eq('id', fileId)
      .maybeSingle()
    if (fileErr || !file) return json({ error: 'Arquivo não encontrado' }, 404)
    if (!file.mime_type.startsWith('image/')) return json({ error: 'A leitura por IA aceita apenas imagens' }, 400)

    const { data: blob, error: dlErr } = await supabase.storage.from('receipts').download(file.storage_path)
    if (dlErr || !blob) return json({ error: 'Não foi possível ler a imagem' }, 404)
    const bytes = new Uint8Array(await blob.arrayBuffer())
    parts = [{ inline_data: { mime_type: file.mime_type, data: toBase64(bytes) } }, { text: PROMPT }]
  }

  const result = await callGemini(apiKey, models, {
      contents: [{ role: 'user', parts }],
      // Cupons longos (40+ itens) geram respostas grandes: folga para não cortar o JSON.
      generationConfig: { temperature: 0, maxOutputTokens: 32768, responseMimeType: 'application/json', responseSchema: SCHEMA },
    })
  if ('error' in result) return json({ error: result.error }, result.status)
  const model = result.model
  const parsed = result.data

  if (parsed.unreadable === true) {
    return json({ error: 'Não consegui ler este comprovante. Tente uma foto mais nítida, reta e bem iluminada.' }, 422)
  }

  const items = (Array.isArray(parsed.items) ? parsed.items : [])
    .map((raw) => {
      const i = raw as Record<string, unknown>
      const ean = digits(i.ean)
      return {
        description: typeof i.description === 'string' ? i.description.trim().slice(0, 200) : '',
        ean: ean.length >= 8 && ean.length <= 14 ? ean : null,
        quantity: num(i.quantity) ?? 1,
        unit: typeof i.unit === 'string' ? i.unit.trim().toUpperCase().slice(0, 10) : null,
        unit_price: num(i.unit_price),
        discount: num(i.discount) ?? 0,
        total: num(i.total),
      }
    })
    .filter((i) => i.description)

  if (items.length === 0) return json({ error: 'Nenhum produto identificado na foto.' }, 422)

  const key = digits(parsed.access_key)
  const cnpj = digits(parsed.store_cnpj)
  return json({
    store_name: typeof parsed.store_name === 'string' ? parsed.store_name.slice(0, 160) : null,
    store_cnpj: cnpj.length === 14 ? cnpj : null,
    purchased_at: fixPurchaseDate(typeof parsed.purchased_at === 'string' ? parsed.purchased_at : null, key),
    access_key: key.length === 44 ? key : null,
    total: num(parsed.total),
    discount: num(parsed.discount),
    items,
    model,
  })
})
