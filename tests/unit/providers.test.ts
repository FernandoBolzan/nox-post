import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ProviderError } from '../../src/lib/errors'
import { facebook } from '../../src/providers/facebook'
import { pfetch, setSleep } from '../../src/providers/http'
import { instagram } from '../../src/providers/instagram'
import { fixText, linkedin } from '../../src/providers/linkedin'
import { FACEBOOK_RULES, INSTAGRAM_RULES, classifyWith } from '../../src/providers/meta'
import { postIdFromRaw, tiktok } from '../../src/providers/tiktok'
import { youtube } from '../../src/providers/youtube'
import { backoffSeconds } from '../../src/services/outbox'
import { signWebhook, signaturesMatch } from '../../src/security/signature'
import { open, seal } from '../../src/security/secretBox'

beforeAll(() => {
  setSleep(async () => {})
  process.env.SECRETS_KEY = 'test-0123456789abcdef0123456789abcdef'
})
afterEach(() => vi.unstubAllGlobals())

const res = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })

describe('pfetch', () => {
  it('tenta de novo em 429 e devolve a resposta boa', async () => {
    const f = vi.fn().mockResolvedValueOnce(res(429, 'slow down')).mockResolvedValueOnce(res(200, { ok: 1 }))
    vi.stubGlobal('fetch', f)
    const r = await pfetch('https://x.test')
    expect(await r.json()).toEqual({ ok: 1 })
    expect(f).toHaveBeenCalledTimes(2)
  })

  it('401 vira reauth, 400 vira fatal com o corpo no detalhe', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(401, 'nope')))
    await expect(pfetch('https://x.test')).rejects.toMatchObject({ kind: 'reauth' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(400, '{"error":"bad"}')))
    await expect(pfetch('https://x.test', { label: 'teste' })).rejects.toMatchObject({ kind: 'fatal', message: 'teste: HTTP 400', detail: '{"error":"bad"}' })
  })

  it('usa a tabela de erros do provider', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(400, '{"error":{"message":"Error validating access token"}}')))
    await expect(pfetch('https://x.test', { classify: classifyWith(FACEBOOK_RULES) })).rejects.toMatchObject({ kind: 'reauth' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(400, '{"error":{"code":2207042}}')))
    await expect(pfetch('https://x.test', { classify: classifyWith(INSTAGRAM_RULES) })).rejects.toMatchObject({ kind: 'fatal', message: 'limite de 25 posts por dia da conta atingido' })
  })

  it('5xx que não passa vira transient', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res(503, 'down')))
    await expect(pfetch('https://x.test', { retries: 1 })).rejects.toMatchObject({ kind: 'transient' })
  })
})

describe('validações', () => {
  const p = (o: any) => ({ text: '', media: [], settings: {}, ...o })
  const img = { url: 'https://cdn.test/a.jpg', type: 'image' as const }
  const vid = { url: 'https://cdn.test/a.mp4', type: 'video' as const }

  it('instagram exige mídia', () => {
    expect(instagram.validate(p({ text: 'oi' }))).toMatch(/pelo menos uma/)
    expect(instagram.validate(p({ media: [img] }))).toBeNull()
  })
  it('youtube exige um vídeo e título', () => {
    expect(youtube.validate(p({ media: [vid] }))).toMatch(/title/)
    expect(youtube.validate(p({ media: [vid], settings: { title: 'Vídeo' } }))).toBeNull()
    expect(youtube.validate(p({ media: [img], settings: { title: 'x' } }))).toMatch(/um vídeo/)
    for (const privacy of ['public', 'unlisted', 'private']) {
      expect(youtube.validate(p({ media: [vid], settings: { title: 'Vídeo', privacy } }))).toBeNull()
    }
    expect(youtube.validate(p({ media: [vid], settings: { title: 'Vídeo', privacy: 'youtube-scheduled' } }))).toMatch(/privacy/)
  })
  it('tiktok exige um vídeo', () => {
    expect(tiktok.validate(p({ media: [vid] }))).toBeNull()
    expect(tiktok.validate(p({ media: [img] }))).toMatch(/um vídeo/)
  })
  it('facebook e linkedin não misturam vídeo com foto', () => {
    expect(facebook.validate(p({ media: [img, vid] }))).toMatch(/misturar/)
    expect(linkedin.validate(p({ media: [img, vid] }))).toMatch(/misturar/)
    expect(linkedin.validate(p({ text: 'só texto' }))).toBeNull()
  })
})

describe('youtube', () => {
  const channel = { externalId: 'channel-1', name: 'Canal', username: null, meta: {} }
  const creds = { accessToken: 'tok' }

  it('agenda no Google em modo privado e aguarda a visibilidade pública', async () => {
    const publishAt = new Date(Date.now() + 86400000).toISOString()
    let privacyStatus = 'private'
    let metadata: any
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      if (init.method === 'HEAD') return new Response(null, { headers: { 'content-length': '3' } })
      if (url === 'https://cdn.test/video.mp4') return new Response(new Uint8Array([1, 2, 3]))
      if (init.method === 'POST') {
        metadata = JSON.parse(String(init.body))
        return new Response(null, { headers: { location: 'https://upload.test/video' } })
      }
      if (init.method === 'PUT') return res(200, { id: 'video-1' })
      return res(200, { items: [{ processingDetails: { processingStatus: 'succeeded' }, status: { privacyStatus, publishAt } }] })
    }))
    const first = await youtube.publish(channel, creds, {
      text: 'Descrição', media: [{ url: 'https://cdn.test/video.mp4', type: 'video' }],
      settings: { title: 'Short', privacy: 'scheduled', publishAt },
    })
    expect(metadata.status).toMatchObject({ privacyStatus: 'private', publishAt })
    if (first.status !== 'processing') throw new Error('Agendamento sem confirmação')
    const scheduled = await youtube.check!(channel, creds, first.pendingData)
    expect(scheduled).toMatchObject({ status: 'processing', checkAt: new Date(publishAt), remoteUrl: 'https://youtu.be/video-1' })
    privacyStatus = 'public'
    expect(await youtube.check!(channel, creds, first.pendingData)).toMatchObject({ status: 'published' })
  })

  it('applies the approved custom thumbnail after YouTube processing succeeds', async () => {
    let processingStatus = 'processing'
    const calls: { url: string; method: string }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      calls.push({ url, method })
      if (url === 'https://cdn.test/video.mp4' && method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': '3' } })
      if (url === 'https://cdn.test/video.mp4' && method === 'GET') return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
      if (url === 'https://upload.test/video' && method === 'PUT') return res(200, { id: 'video-1' })
      if (url.startsWith('https://www.googleapis.com/upload/youtube/v3/videos?')) return new Response(null, { status: 200, headers: { location: 'https://upload.test/video' } })
      if (url.startsWith('https://www.googleapis.com/youtube/v3/videos?')) {
        return res(200, { items: [{ processingDetails: { processingStatus } }] })
      }
      if (url === 'https://cdn.test/cover.png' && method === 'GET') return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } })
      if (url.startsWith('https://www.googleapis.com/upload/youtube/v3/thumbnails/set?')) return res(200, { items: [] })
      return res(404, 'unexpected request')
    }))

    const first = await youtube.publish(channel, creds, {
      text: 'Descrição aprovada.', media: [{ url: 'https://cdn.test/video.mp4', type: 'video', thumbnail: 'https://cdn.test/cover.png' }],
      settings: { title: 'Vídeo', privacy: 'unlisted' },
    })
    expect(first).toMatchObject({ status: 'processing', pendingData: { videoId: 'video-1', thumbnailUrl: 'https://cdn.test/cover.png' } })

    const pending = (first as { status: 'processing'; pendingData: unknown }).pendingData
    expect(await youtube.check!(channel, creds, pending)).toMatchObject({ status: 'processing' })
    expect(calls.some(call => call.url.startsWith('https://www.googleapis.com/upload/youtube/v3/thumbnails/set?'))).toBe(false)

    processingStatus = 'succeeded'
    expect(await youtube.check!(channel, creds, pending)).toEqual({ status: 'published', remoteId: 'video-1', remoteUrl: 'https://youtu.be/video-1' })
    const thumbnailCall = calls.find(call => call.url.startsWith('https://www.googleapis.com/upload/youtube/v3/thumbnails/set?'))
    expect(thumbnailCall?.method).toBe('POST')
    expect(thumbnailCall?.url).toContain('videoId=video-1')
  })
})

describe('instagram', () => {
  const channel = { externalId: '1789', name: 'Loja', username: 'loja', meta: { pageId: '55' } }
  const creds = { accessToken: 'tok' }

  it('carrossel: cria containers, espera, cria o carrossel e publica', async () => {
    const calls: string[] = []
    let n = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url.split('?')[0]}`)
      if (url.includes('/1789/media_publish')) return res(200, { id: 'MEDIA1' })
      if (url.includes('/1789/media?') && url.includes('CAROUSEL')) return res(200, { id: 'CAR' })
      if (url.includes('/1789/media?')) return res(200, { id: `C${++n}` })
      if (url.includes('fields=status_code')) return res(200, { status_code: 'FINISHED' })
      if (url.includes('fields=permalink')) return res(200, { permalink: 'https://instagram.com/p/xyz' })
      return res(404, 'inesperado')
    }))
    const media = [{ url: 'https://cdn.test/a.jpg', type: 'image' as const }, { url: 'https://cdn.test/b.jpg', type: 'image' as const }]
    const first = await instagram.publish(channel, creds, { text: 'legenda', media, settings: {} })
    expect(first).toMatchObject({ status: 'processing', pendingData: { postType: 'carousel', containers: ['C1', 'C2'] } })
    const second = await instagram.check!(channel, creds, (first as any).pendingData)
    expect(second).toMatchObject({ status: 'processing', pendingData: { carouselId: 'CAR' } })
    const third = await instagram.check!(channel, creds, (second as any).pendingData)
    expect(third).toEqual({ status: 'published', remoteId: 'MEDIA1', remoteUrl: 'https://instagram.com/p/xyz' })
  })

  it('container com ERROR vira falha com a mensagem traduzida', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => res(200, { status_code: 'ERROR', status: 'Error: 2207026' })))
    await expect(instagram.check!(channel, creds, { postType: 'single', containers: ['C1'], message: '' }))
      .rejects.toMatchObject({ kind: 'fatal', message: 'instagram: formato de vídeo não suportado' })
  })

  it('publica um Story como STORIES, sem confundir com Reel', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url)
      if (url.includes('/1789/media?')) return res(200, { id: 'STORY_CONTAINER' })
      if (url.includes('fields=status_code')) return res(200, { status_code: 'FINISHED' })
      if (url.includes('/1789/media_publish?')) return res(200, { id: 'STORY1' })
      return res(404, 'unexpected request')
    }))

    const first = await instagram.publish(channel, creds, {
      text: 'Texto aprovado.', media: [{ url: 'https://cdn.test/story.mp4', type: 'video' }], settings: { post_type: 'story' },
    })
    expect(first).toMatchObject({ status: 'processing', pendingData: { postType: 'stories' } })
    expect(calls[0]).toContain('media_type=STORIES')
    expect(calls[0]).not.toContain('media_type=REELS')

    const second = await instagram.check!(channel, creds, (first as { status: 'processing'; pendingData: unknown }).pendingData)
    expect(second).toMatchObject({ status: 'published', remoteId: 'STORY1' })
  })
})

describe('facebook', () => {
  const channel = { externalId: 'page-1', name: 'Página', username: null, meta: {} }
  const creds = { accessToken: 'tok' }

  it('sends video description and custom thumbnail to the Page Videos API', async () => {
    let videoRequest: { body?: unknown; headers?: unknown } | undefined
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === 'https://cdn.test/cover.png') return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 })
      if (url.startsWith('https://graph.facebook.com/') && url.includes('/page-1/videos?')) {
        videoRequest = { body: init.body, headers: init.headers }
        return res(200, { id: 'fb-video-1' })
      }
      return res(404, 'unexpected request')
    }))

    const outcome = await facebook.publish(channel, creds, {
      text: 'Legenda aprovada.',
      media: [{ url: 'https://cdn.test/video.mp4', type: 'video', thumbnail: 'https://cdn.test/cover.png' }],
      settings: { title: 'Vídeo de teste' },
    })

    expect(outcome).toEqual({ status: 'published', remoteId: 'fb-video-1', remoteUrl: 'https://www.facebook.com/reel/fb-video-1' })
    expect(videoRequest?.body).toBeInstanceOf(FormData)
    const form = videoRequest?.body as FormData
    expect(form.get('file_url')).toBe('https://cdn.test/video.mp4')
    expect(form.get('description')).toBe('Legenda aprovada.')
    expect(form.get('title')).toBe('Vídeo de teste')
    expect(form.get('published')).toBe('true')
    expect(form.get('thumb')).toBeInstanceOf(Blob)
    expect((form.get('thumb') as File).type).toBe('image/png')
    expect((videoRequest?.headers as Record<string, string> | undefined)?.['Content-Type']).toBeUndefined()
  })
})

describe('utilitários', () => {
  it('fixText escapa a sintaxe do LinkedIn mas mantém menção de empresa', () => {
    expect(fixText('oi (teste) #tag')).toBe('oi \\(teste\\) \\#tag')
    expect(fixText('fala @[Nox](urn:li:organization:123) *top*')).toBe('fala @[Nox](urn:li:organization:123) \\*top\\*')
  })
  it('postIdFromRaw lê o int64 do TikTok sem arredondar', () => {
    expect(postIdFromRaw('{"data":{"publicaly_available_post_id":[7300123456789012345],"status":"PUBLISH_COMPLETE"}}')).toBe('7300123456789012345')
  })
  it('assinatura de webhook no formato do Nox', () => {
    const sig = signWebhook('segredo', '1700000000', '{"a":1}')
    expect(signaturesMatch(sig, sig)).toBe(true)
    expect(signaturesMatch(sig, signWebhook('outro', '1700000000', '{"a":1}'))).toBe(false)
  })
  it('secretBox ida e volta', () => {
    expect(open(seal('token'))).toBe('token')
  })
  it('backoff dobra até 6h', () => {
    expect([1, 2, 3].map(backoffSeconds)).toEqual([30, 60, 120])
    expect(backoffSeconds(30)).toBe(6 * 3600)
  })
  it('ProviderError guarda o tipo', () => {
    expect(new ProviderError('reauth', 'x').kind).toBe('reauth')
  })
})
