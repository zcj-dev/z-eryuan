/**
 * z-eryuan · offline logic tests (node:test, no Electron, no network)
 * Run: node --test tests/
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { normalizeConfig, publicConfig, createConfigStore, DEFAULTS } = require('../src/main/config')
const { endpointFor, redactSecrets, validatePayload, proxyChatCompletion } = require('../src/main/api')

test('normalizeConfig trims and strips trailing slash', () => {
  const c = normalizeConfig({ baseURL: '  https://api.example.com/v1/// ', model: ' gpt-x ', apiKey: '  k ' })
  assert.equal(c.baseURL, 'https://api.example.com/v1')
  assert.equal(c.model, 'gpt-x')
  assert.equal(c.apiKey, 'k')
})

test('normalizeConfig defaults', () => {
  const c = normalizeConfig({})
  assert.equal(c.temperature, DEFAULTS.temperature)
  assert.equal(c.systemPrompt, DEFAULTS.systemPrompt)
})

test('normalizeConfig rejects non-objects', () => {
  assert.throws(() => normalizeConfig(null), TypeError)
  assert.throws(() => normalizeConfig([]), TypeError)
})

test('normalizeConfig rejects bad temperature', () => {
  assert.throws(() => normalizeConfig({ temperature: 3 }), /Temperature/)
  assert.throws(() => normalizeConfig({ temperature: 'abc' }), /Temperature/)
  assert.throws(() => normalizeConfig({ temperature: -0.1 }), /Temperature/)
})

test('normalizeConfig rejects /chat/completions in baseURL', () => {
  assert.throws(() => normalizeConfig({ baseURL: 'https://x/v1/chat/completions' }), /chat\/completions/)
})

test('normalizeConfig rejects non-http and credential-bearing URLs', () => {
  assert.throws(() => normalizeConfig({ baseURL: 'ftp://x' }), /Base URL/)
  assert.throws(() => normalizeConfig({ baseURL: 'https://u:p@x/v1' }), /Base URL/)
  assert.throws(() => normalizeConfig({ baseURL: 'https://x/v1?q=1' }), /Base URL/)
  assert.throws(() => normalizeConfig({ baseURL: 'not a url' }), /Base URL/)
})

test('publicConfig hides the key but keeps hasApiKey', () => {
  const p = publicConfig({ apiKey: 'sk-secret' })
  assert.equal(p.apiKey, undefined)
  assert.equal(p.hasApiKey, true)
  assert.equal(publicConfig({}).hasApiKey, false)
})

test('config store round-trips and backs up corrupt files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zy-config-'))
  const file = path.join(dir, 'config.json')
  const store = createConfigStore(file)
  assert.deepEqual(store.load(), { ...DEFAULTS })
  store.save({ baseURL: 'http://127.0.0.1:11434/v1', model: 'qwen', apiKey: 'k' })
  assert.equal(store.load().model, 'qwen')
  fs.writeFileSync(file, '{not json', 'utf8')
  assert.throws(() => store.load(), /配置文件损坏/)
  assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('config.json.invalid-')))
})

test('endpointFor appends /chat/completions', () => {
  assert.equal(endpointFor('http://x/v1'), 'http://x/v1/chat/completions')
})

test('redactSecrets masks the key and any Bearer token', () => {
  const out = redactSecrets('key sk-abc failed, Bearer sk-xyz', 'sk-abc')
  assert.ok(!out.includes('sk-abc'))
  assert.ok(!out.includes('sk-xyz'))
  assert.ok(out.includes('[已隐藏密钥]'))
})

test('validatePayload accepts valid messages', () => {
  assert.doesNotThrow(() => validatePayload({ messages: [{ role: 'user', content: 'hi' }] }))
})

test('validatePayload rejects empty / bad roles / too-long content', () => {
  assert.throws(() => validatePayload({ messages: [] }), /1 到 200/)
  assert.throws(() => validatePayload({}), /1 到 200/)
  assert.throws(() => validatePayload({ messages: [{ role: 'tool', content: 'x' }] }), /消息格式/)
  assert.throws(() => validatePayload({ messages: [{ role: 'user', content: 1 }] }), /消息格式/)
  assert.throws(() => validatePayload({ messages: [{ role: 'user', content: 'x'.repeat(200001) }] }), /长度超出/)
})

test('proxyChatCompletion returns content via fake fetch', async () => {
  let seen = null
  const fetchImpl = async (url, opts) => {
    seen = { url, opts }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        id: 'chatcmpl-1',
        model: 'm',
        choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }],
        usage: { total_tokens: 5 }
      })
    }
  }
  const r = await proxyChatCompletion(
    { baseURL: 'http://127.0.0.1:11434/v1', model: 'm', apiKey: 'k' },
    { messages: [{ role: 'user', content: 'hi' }] },
    { fetchImpl }
  )
  assert.equal(r.content, 'hello')
  assert.equal(r.model, 'm')
  assert.equal(r.finishReason, 'stop')
  assert.equal(seen.url, 'http://127.0.0.1:11434/v1/chat/completions')
  assert.equal(JSON.parse(seen.opts.body).stream, false)
})

test('proxyChatCompletion errors carry HTTP hint and redact the key', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 401,
    text: async () => JSON.stringify({ error: { message: 'bad key k-secret' } })
  })
  await assert.rejects(
    () => proxyChatCompletion(
      { baseURL: 'http://127.0.0.1:11434/v1', model: 'm', apiKey: 'k-secret' },
      { messages: [{ role: 'user', content: 'hi' }] },
      { fetchImpl }
    ),
    (e) => /HTTP 401/.test(e.message) && !e.message.includes('k-secret')
  )
})

test('proxyChatCompletion requires baseURL and model', async () => {
  await assert.rejects(
    () => proxyChatCompletion({ baseURL: '', model: '' }, { messages: [{ role: 'user', content: 'x' }] }),
    /Base URL 和 Model/
  )
})

test('proxyChatCompletion surfaces non-JSON body', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => '<html>' })
  await assert.rejects(
    () => proxyChatCompletion(
      { baseURL: 'http://127.0.0.1:11434/v1', model: 'm' },
      { messages: [{ role: 'user', content: 'x' }] },
      { fetchImpl }
    ),
    /有效 JSON/
  )
})
