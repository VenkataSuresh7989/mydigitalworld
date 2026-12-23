import { createHmac, timingSafeEqual } from 'node:crypto'
import { getStore } from '@netlify/blobs'
import workflows from '../../server/index.js'

const DATABASE_KEY = 'database'
const SESSION_COOKIE = 'mydigitalworld_session'
const SESSION_DURATION = 60 * 60 * 1000
const MAX_BODY_BYTES = 1100 * 1024
const { applyAction, findFrame, findTab, getFields, validateImage } = workflows
const store = getStore('mydigitalworld')

function jsonResponse(status, value, headers = {}) {
  return Response.json(value, { status, headers })
}

function getPassword() {
  const password = process.env.APP_PASSWORD
  if (!password) {
    throw Object.assign(new Error('Set APP_PASSWORD in Netlify environment variables with Functions access.'), { status: 503 })
  }
  return password
}

function signature(expiry) {
  return createHmac('sha256', getPassword()).update(String(expiry)).digest('base64url')
}

function authenticated(request) {
  const cookie = request.headers.get('cookie') || ''
  const value = cookie.split(';').map(part => part.trim()).find(part => part.startsWith(`${SESSION_COOKIE}=`))
  if (!value) return 0
  const [expiryText, suppliedSignature] = decodeURIComponent(value.slice(SESSION_COOKIE.length + 1)).split('.')
  const expiry = Number(expiryText)
  if (!Number.isSafeInteger(expiry) || expiry <= Date.now() || !suppliedSignature) return 0
  const expected = Buffer.from(signature(expiry))
  const supplied = Buffer.from(suppliedSignature)
  return expected.length === supplied.length && timingSafeEqual(expected, supplied) ? expiry : 0
}

function sessionCookie(request, value, maxAge) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : ''
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`
}

function sanitizeDatabase(data) {
  return {
    ...data,
    tabs: data.tabs.map(tab => ({
      ...tab,
      images: tab.images.map(image => {
        const metadata = { ...image }
        delete metadata.data
        return metadata
      })
    }))
  }
}

async function loadDatabase() {
  const entry = await store.getWithMetadata(DATABASE_KEY, { type: 'json', consistency: 'strong' })
  return entry || { data: { tabs: [] }, etag: null }
}

async function mutate(action) {
  let uploadedKey = ''
  if (action.action === 'uploadImage') {
    validateImage(action.image)
    uploadedKey = `images/${action.tabId}/${action.image.id}`
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const entry = await loadDatabase()
    const current = entry.data || { tabs: [] }
    const updated = JSON.parse(JSON.stringify(current))
    const result = applyAction(updated, action)
    if (uploadedKey && attempt === 0) {
      const savedImage = await store.set(
        uploadedKey,
        Buffer.from(action.image.data, 'base64'),
        { metadata: { name: action.image.name || '', contentType: action.image.contentType }, onlyIfNew: true }
      )
      if (!savedImage.modified) {
        throw Object.assign(new Error('Image ID already exists.'), { status: 409 })
      }
    }
    const imageKeys = data => new Set(data.tabs.flatMap(tab => tab.images.map(image => `images/${tab.id}/${image.id}`)))
    const previousImages = imageKeys(current)
    const retainedImages = imageKeys(updated)
    const write = await store.setJSON(DATABASE_KEY, sanitizeDatabase(updated), entry.etag
      ? { onlyIfMatch: entry.etag }
      : { onlyIfNew: true })
    if (!write.modified) continue
    for (const key of previousImages) {
      if (!retainedImages.has(key)) await store.delete(key)
    }
    return result
  }
  if (uploadedKey) await store.delete(uploadedKey)
  throw Object.assign(new Error('The data changed during this update. Please try again.'), { status: 409 })
}

async function handle(request) {
  const url = new URL(request.url)
  const pathname = url.pathname.replace(/\/+$/, '') || '/'

  if (pathname === '/api/health' && request.method === 'GET') {
    return jsonResponse(200, { status: 'ok' })
  }
  if (pathname === '/api/login' && request.method === 'POST') {
    const body = await readBody(request)
    const expected = Buffer.from(getPassword())
    const supplied = Buffer.from(typeof body.password === 'string' ? body.password : '')
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
      return jsonResponse(401, { error: 'That password is not correct. Please try again.' })
    }
    const expiry = Date.now() + SESSION_DURATION
    const token = `${expiry}.${signature(expiry)}`
    return jsonResponse(200, { authenticated: true, expiresAt: expiry }, {
      'Set-Cookie': sessionCookie(request, token, SESSION_DURATION / 1000),
      'Cache-Control': 'no-store'
    })
  }
  if (pathname === '/api/session' && request.method === 'GET') {
    const expiresAt = authenticated(request)
    return jsonResponse(200, { authenticated: Boolean(expiresAt), expiresAt }, { 'Cache-Control': 'no-store' })
  }
  if (pathname === '/api/logout' && request.method === 'POST') {
    return jsonResponse(200, { authenticated: false }, { 'Set-Cookie': sessionCookie(request, '', 0) })
  }
  if (!authenticated(request)) return jsonResponse(401, { error: 'Please sign in again.' })

  if (pathname === '/api/tabs' && request.method === 'GET') {
    const { data } = await loadDatabase()
    return jsonResponse(200, data.tabs.map(({ id, name, createdAt, updatedAt }) => ({ id, name, createdAt, updatedAt })))
  }
  if (pathname === '/api/workspace' && request.method === 'GET') {
    const { data } = await loadDatabase()
    const tabId = url.searchParams.get('tabId')
    const frameId = url.searchParams.get('frameId')
    const result = {
      tabs: data.tabs.map(({ id, name, createdAt, updatedAt }) => ({ id, name, createdAt, updatedAt })),
      frames: [],
      fields: []
    }
    if (tabId) {
      const tab = findTab(data, tabId)
      result.frames = tab.frames.map(({ id, name, createdAt, updatedAt }) => ({ id, name, createdAt, updatedAt }))
      if (frameId && tab.frames.some(frame => frame.id === frameId)) {
        result.fields = getFields(tabId, tab, findFrame(tab, frameId))
      }
    }
    return jsonResponse(200, result)
  }
  const collectionMatch = pathname.match(/^\/api\/tabs\/([^/]+)(?:\/frames(?:\/([^/]+)(?:\/fields)?)?)?$/)
  if (collectionMatch && request.method === 'GET') {
    const [, encodedTabId, encodedFrameId] = collectionMatch
    const tabId = decodeURIComponent(encodedTabId)
    const { data } = await loadDatabase()
    const tab = findTab(data, tabId)
    if (!pathname.includes('/frames')) {
      return jsonResponse(200, { id: tab.id, name: tab.name, createdAt: tab.createdAt, updatedAt: tab.updatedAt })
    }
    if (!encodedFrameId) {
      return jsonResponse(200, tab.frames.map(({ id, name, createdAt, updatedAt }) => ({ id, name, createdAt, updatedAt })))
    }
    const frame = findFrame(tab, decodeURIComponent(encodedFrameId))
    if (pathname.endsWith('/fields')) return jsonResponse(200, getFields(tabId, tab, frame))
    return jsonResponse(200, { id: frame.id, name: frame.name, createdAt: frame.createdAt, updatedAt: frame.updatedAt })
  }
  const imageMatch = pathname.match(/^\/api\/tabs\/([^/]+)\/images\/([^/]+)$/)
  if (imageMatch && request.method === 'GET') {
    const [, tabId, imageId] = imageMatch.map(decodeURIComponent)
    const entry = await store.getWithMetadata(`images/${tabId}/${imageId}`, { type: 'arrayBuffer' })
    if (!entry) return jsonResponse(404, { error: 'Image not found.' })
    return new Response(entry.data, {
      headers: {
        'Content-Type': entry.metadata?.contentType || 'application/octet-stream',
        'Cache-Control': 'private, max-age=31536000, immutable'
      }
    })
  }
  if (pathname === '/api/actions' && request.method === 'POST') {
    return jsonResponse(200, await mutate(await readBody(request)))
  }
  return jsonResponse(404, { error: 'API route not found.' })
}

async function readBody(request) {
  const text = await request.text()
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) {
    throw Object.assign(new Error('Request body is too large.'), { status: 413 })
  }
  try {
    return JSON.parse(text)
  } catch {
    throw Object.assign(new Error('Request body must be valid JSON.'), { status: 400 })
  }
}

export default async function handler(request) {
  try {
    return await handle(request)
  } catch (error) {
    const status = error.status || 500
    if (status >= 500) console.error('Netlify API request failed:', error)
    return jsonResponse(status, { error: error.message || 'Internal server error.' })
  }
}

export const config = { path: '/api/*' }
