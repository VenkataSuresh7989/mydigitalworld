const fs = require('fs')
const http = require('http')
const path = require('path')
const { randomUUID, createHmac, timingSafeEqual } = require('crypto')

const PORT = Number(process.env.API_PORT || 3001)
const DATA_FILE = path.resolve(process.env.MYDIGITALWORLD_DATA_FILE || path.join(__dirname, 'data', 'database.json'))
const DIST_DIR = path.join(__dirname, '..', 'dist')
const MAX_BODY_BYTES = 12 * 1024 * 1024
const MAX_IMAGE_BYTES = 650 * 1024
const SESSION_COOKIE = 'mydigitalworld_session'
const SESSION_DURATION = 60 * 60 * 1000
const fieldTypes = new Set(['direct', 'keyValue', 'textImages'])
let database
let writeQueue = Promise.resolve()

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

function appPassword() {
  return process.env.APP_PASSWORD || process.env.VUE_APP_LOGIN_PASSWORD || 'Suresh@7989'
}

function sessionSignature(expiry) {
  return createHmac('sha256', appPassword()).update(String(expiry)).digest('base64url')
}

function getSessionExpiry(request) {
  const cookie = request.headers.cookie || ''
  const value = cookie.split(';').map(part => part.trim()).find(part => part.startsWith(`${SESSION_COOKIE}=`))
  if (!value) return 0
  const [expiryText, suppliedSignature] = decodeURIComponent(value.slice(SESSION_COOKIE.length + 1)).split('.')
  const expiry = Number(expiryText)
  if (!Number.isSafeInteger(expiry) || expiry <= Date.now() || !suppliedSignature) return 0
  const expected = Buffer.from(sessionSignature(expiry))
  const supplied = Buffer.from(suppliedSignature)
  return expected.length === supplied.length && timingSafeEqual(expected, supplied) ? expiry : 0
}

function setSessionCookie(request, response, value, maxAge) {
  const secure = request.socket.encrypted ? '; Secure' : ''
  response.setHeader('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`)
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = ''
    let bytes = 0
    request.setEncoding('utf8')
    request.on('data', chunk => {
      bytes += Buffer.byteLength(chunk)
      if (bytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body is too large.'), { status: 413 }))
        request.destroy()
        return
      }
      body += chunk
    })
    request.on('end', () => {
      if (!body) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(body))
      } catch {
        reject(Object.assign(new Error('Request body must be valid JSON.'), { status: 400 }))
      }
    })
    request.on('error', reject)
  })
}

function assertName(name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw Object.assign(new Error('A non-empty name is required.'), { status: 400 })
  }
}

function findTab(data, tabId) {
  const tab = data.tabs.find(item => item.id === tabId)
  if (!tab) throw Object.assign(new Error('Tab not found.'), { status: 404 })
  return tab
}

function findFrame(tab, frameId) {
  const frame = tab.frames.find(item => item.id === frameId)
  if (!frame) throw Object.assign(new Error('Frame not found.'), { status: 404 })
  return frame
}

function findField(frame, fieldId) {
  const field = frame.fields.find(item => item.id === fieldId)
  if (!field) throw Object.assign(new Error('Field not found.'), { status: 404 })
  return field
}

function validateImage(image) {
  if (!image || typeof image.id !== 'string' || !image.id ||
      typeof image.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data) ||
      typeof image.contentType !== 'string' || !image.contentType.startsWith('image/')) {
    throw Object.assign(new Error('Image data is invalid.'), { status: 400 })
  }
  if (Buffer.from(image.data, 'base64').length > MAX_IMAGE_BYTES) {
    throw Object.assign(new Error('An image exceeds the 650 KiB per-image limit.'), { status: 413 })
  }
}

function applyAction(data, action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) {
    throw Object.assign(new Error('Action data must be a JSON object.'), { status: 400 })
  }
  const now = Date.now()
  switch (action.action) {
    case 'createTab': {
      assertName(action.name)
      const tab = { id: randomUUID(), name: action.name.trim(), createdAt: now, updatedAt: now, frames: [], images: [] }
      data.tabs.push(tab)
      return { id: tab.id }
    }
    case 'renameTab': {
      assertName(action.name)
      const tab = findTab(data, action.tabId)
      tab.name = action.name.trim()
      tab.updatedAt = now
      return {}
    }
    case 'createFrame': {
      assertName(action.name)
      const tab = findTab(data, action.tabId)
      const frame = { id: randomUUID(), name: action.name.trim(), createdAt: now, updatedAt: now, fields: [] }
      tab.frames.push(frame)
      tab.updatedAt = now
      return { id: frame.id }
    }
    case 'renameFrame': {
      assertName(action.name)
      const tab = findTab(data, action.tabId)
      const frame = findFrame(tab, action.frameId)
      frame.name = action.name.trim()
      frame.updatedAt = now
      tab.updatedAt = now
      return {}
    }
    case 'deleteTab': {
      findTab(data, action.tabId)
      data.tabs = data.tabs.filter(tab => tab.id !== action.tabId)
      return {}
    }
    case 'deleteFrame': {
      const tab = findTab(data, action.tabId)
      findFrame(tab, action.frameId)
      tab.frames = tab.frames.filter(frame => frame.id !== action.frameId)
      tab.images = tab.images.filter(image => image.frameId !== action.frameId)
      tab.updatedAt = now
      return {}
    }
    case 'uploadImage': {
      const tab = findTab(data, action.tabId)
      const frame = findFrame(tab, action.frameId)
      if (typeof action.fieldId !== 'string' || !action.fieldId) {
        throw Object.assign(new Error('Field ID is required for an image upload.'), { status: 400 })
      }
      validateImage(action.image)
      if (tab.images.some(image => image.id === action.image.id)) {
        throw Object.assign(new Error('Image ID already exists.'), { status: 409 })
      }
      tab.images.push({ ...action.image, frameId: frame.id, fieldId: action.fieldId, createdAt: now })
      return {}
    }
    case 'removeUploadedImages': {
      const tab = findTab(data, action.tabId)
      const imageIds = new Set(Array.isArray(action.imageIds) ? action.imageIds : [])
      tab.images = tab.images.filter(image => (
        !imageIds.has(image.id) || image.fieldId !== action.fieldId
      ))
      return {}
    }
    case 'saveField': {
      const tab = findTab(data, action.tabId)
      const frame = findFrame(tab, action.frameId)
      const field = action.field
      if (!field || !fieldTypes.has(field.type) || typeof field.label !== 'string' || !field.label.trim()) {
        throw Object.assign(new Error('Field data is invalid.'), { status: 400 })
      }
      const fieldId = action.fieldId || randomUUID()
      const existing = frame.fields.find(item => item.id === fieldId)
      const images = action.images
      if (!Array.isArray(images)) {
        throw Object.assign(new Error('Field images must be an array.'), { status: 400 })
      }
      if (images.length > 10) {
        throw Object.assign(new Error('A text and images field can contain up to 10 images.'), { status: 400 })
      }
      images.forEach(validateImage)
      const imageIds = field.imageIds
      if (!Array.isArray(imageIds) ||
          imageIds.some(id => typeof id !== 'string') ||
          new Set(imageIds).size !== imageIds.length ||
          new Set(images.map(image => image.id)).size !== images.length ||
          images.some(image => !imageIds.includes(image.id))) {
        throw Object.assign(new Error('Field image references are invalid.'), { status: 400 })
      }
      const existingImageIds = new Set(tab.images.filter(image => image.fieldId === fieldId).map(image => image.id))
      const newImageIds = new Set(images.map(image => image.id))
      if (imageIds.some(id => !existingImageIds.has(id) && !newImageIds.has(id)) ||
          images.some(image => tab.images.some(item => item.id === image.id && item.fieldId !== fieldId))) {
        throw Object.assign(new Error('Field image references are invalid.'), { status: 400 })
      }
      const values = field.type === 'direct'
        ? (Array.isArray(field.values) ? field.values : [typeof field.value === 'string' ? field.value : ''])
        : []
      if (values.some(value => typeof value !== 'string')) {
        throw Object.assign(new Error('Direct field values must be strings.'), { status: 400 })
      }
      const savedField = {
        id: fieldId,
        type: field.type,
        label: field.label.trim(),
        values,
        value: values[0] || '',
        pairs: field.type === 'keyValue' && Array.isArray(field.pairs) ? field.pairs : [],
        text: field.type === 'textImages' && typeof field.text === 'string' ? field.text : '',
        imageIds: field.type === 'textImages' ? imageIds : [],
        createdAt: existing ? existing.createdAt : now,
        updatedAt: now
      }
      frame.fields = existing
        ? frame.fields.map(item => item.id === fieldId ? savedField : item)
        : [...frame.fields, savedField]
      const retainedImageIds = new Set(savedField.imageIds)
      const requestedRemovals = new Set(Array.isArray(action.removeImageIds) ? action.removeImageIds : [])
      tab.images = tab.images.filter(image => {
        if (image.fieldId !== fieldId) return true
        return retainedImageIds.has(image.id) && !requestedRemovals.has(image.id)
      })
      images.forEach(image => {
        tab.images = tab.images.filter(item => item.id !== image.id)
        tab.images.push({ ...image, frameId: frame.id, fieldId, createdAt: now })
      })
      tab.updatedAt = now
      return { id: fieldId }
    }
    case 'deleteField': {
      const tab = findTab(data, action.tabId)
      const frame = findFrame(tab, action.frameId)
      const field = findField(frame, action.fieldId)
      frame.fields = frame.fields.filter(item => item.id !== field.id)
      const imageIds = new Set(field.imageIds || [])
      tab.images = tab.images.filter(image => !imageIds.has(image.id))
      tab.updatedAt = now
      return {}
    }
    default:
      throw Object.assign(new Error('Unknown action.'), { status: 400 })
  }
}

async function persist(data) {
  await fs.promises.mkdir(path.dirname(DATA_FILE), { recursive: true })
  const temporaryFile = `${DATA_FILE}.${process.pid}.tmp`
  await fs.promises.writeFile(temporaryFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  await fs.promises.rename(temporaryFile, DATA_FILE)
}

function queueAction(action) {
  const operation = writeQueue.then(async () => {
    const updated = JSON.parse(JSON.stringify(database))
    const result = applyAction(updated, action)
    await persist(updated)
    database = updated
    return result
  })
  writeQueue = operation.catch(() => {})
  return operation
}

function getFields(tabId, tab, frame) {
  const imagesById = new Map(tab.images.map(image => [image.id, image]))
  return frame.fields.map(field => ({
    ...field,
    images: (field.imageIds || []).map(id => {
      const image = imagesById.get(id)
      return image && {
        id: image.id,
        name: image.name,
        url: `/api/tabs/${encodeURIComponent(tabId)}/images/${encodeURIComponent(image.id)}`
      }
    }).filter(Boolean)
  }))
}

async function serveStatic(request, response, pathname) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    sendJson(response, 405, { error: 'Method not allowed.' })
    return
  }
  let decodedPath
  try {
    decodedPath = decodeURIComponent(pathname)
  } catch {
    sendJson(response, 400, { error: 'Invalid URL path.' })
    return
  }
  const requestedPath = decodedPath === '/' ? '/index.html' : decodedPath
  const filePath = path.resolve(DIST_DIR, `.${requestedPath}`)
  if (filePath !== DIST_DIR && !filePath.startsWith(`${DIST_DIR}${path.sep}`)) {
    sendJson(response, 403, { error: 'Forbidden.' })
    return
  }
  let resolvedPath = filePath
  try {
    const stat = await fs.promises.stat(resolvedPath)
    if (stat.isDirectory()) resolvedPath = path.join(resolvedPath, 'index.html')
  } catch {
    resolvedPath = path.join(DIST_DIR, 'index.html')
  }
  try {
    const content = await fs.promises.readFile(resolvedPath)
    const contentType = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon'
    }[path.extname(resolvedPath).toLowerCase()] || 'application/octet-stream'
    response.writeHead(200, { 'Content-Type': contentType })
    response.end(request.method === 'HEAD' ? undefined : content)
  } catch {
    sendJson(response, 404, { error: 'Production files are missing. Run npm run build first.' })
  }
}

async function handleRequest(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`)
  const pathname = url.pathname.replace(/\/+$/, '') || '/'
  if (pathname === '/api/health' && request.method === 'GET') {
    sendJson(response, 200, { status: 'ok' })
    return
  }
  if (pathname === '/api/login' && request.method === 'POST') {
    const body = await readBody(request)
    const expected = Buffer.from(appPassword())
    const supplied = Buffer.from(typeof body.password === 'string' ? body.password : '')
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
      sendJson(response, 401, { error: 'That password is not correct. Please try again.' })
      return
    }
    const expiry = Date.now() + SESSION_DURATION
    setSessionCookie(request, response, `${expiry}.${sessionSignature(expiry)}`, SESSION_DURATION / 1000)
    sendJson(response, 200, { authenticated: true, expiresAt: expiry })
    return
  }
  if (pathname === '/api/session' && request.method === 'GET') {
    const expiresAt = getSessionExpiry(request)
    sendJson(response, 200, { authenticated: Boolean(expiresAt), expiresAt })
    return
  }
  if (pathname === '/api/logout' && request.method === 'POST') {
    setSessionCookie(request, response, '', 0)
    sendJson(response, 200, { authenticated: false })
    return
  }
  if (pathname.startsWith('/api/') && !getSessionExpiry(request)) {
    sendJson(response, 401, { error: 'Please sign in again.' })
    return
  }
  if (!pathname.startsWith('/api/')) {
    await serveStatic(request, response, pathname)
    return
  }
  if (pathname === '/api/tabs' && request.method === 'GET') {
    sendJson(response, 200, database.tabs.map(({ id, name, createdAt, updatedAt }) => ({ id, name, createdAt, updatedAt })))
    return
  }
  if (pathname === '/api/workspace' && request.method === 'GET') {
    const tabs = database.tabs.map(({ id, name, createdAt, updatedAt }) => ({ id, name, createdAt, updatedAt }))
    const result = { tabs, frames: [], fields: [] }
    const tabId = url.searchParams.get('tabId')
    const frameId = url.searchParams.get('frameId')
    if (tabId) {
      const tab = findTab(database, tabId)
      result.frames = tab.frames.map(({ id, name, createdAt, updatedAt }) => ({ id, name, createdAt, updatedAt }))
      if (frameId && tab.frames.some(frame => frame.id === frameId)) {
        result.fields = getFields(tabId, tab, findFrame(tab, frameId))
      }
    }
    sendJson(response, 200, result)
    return
  }
  const imageMatch = pathname.match(/^\/api\/tabs\/([^/]+)\/images\/([^/]+)$/)
  if (imageMatch && request.method === 'GET') {
    const [, encodedTabId, encodedImageId] = imageMatch
    const tab = findTab(database, decodeURIComponent(encodedTabId))
    const image = tab.images.find(item => item.id === decodeURIComponent(encodedImageId))
    if (!image) throw Object.assign(new Error('Image not found.'), { status: 404 })
    const imageData = Buffer.from(image.data, 'base64')
    response.writeHead(200, {
      'Content-Type': image.contentType || 'application/octet-stream',
      'Content-Length': imageData.length,
      'Cache-Control': 'private, max-age=31536000, immutable'
    })
    response.end(imageData)
    return
  }
  const match = pathname.match(/^\/api\/tabs\/([^/]+)(?:\/frames(?:\/([^/]+)(?:\/fields)?)?)?$/)
  if (match && request.method === 'GET') {
    const [, tabId, frameId] = match
    const tab = findTab(database, decodeURIComponent(tabId))
    if (!pathname.includes('/frames')) {
      sendJson(response, 200, { id: tab.id, name: tab.name, createdAt: tab.createdAt, updatedAt: tab.updatedAt })
    } else if (!frameId) {
      sendJson(response, 200, tab.frames.map(({ id, name, createdAt, updatedAt }) => ({ id, name, createdAt, updatedAt })))
    } else {
      const frame = findFrame(tab, decodeURIComponent(frameId))
      if (!pathname.endsWith('/fields')) {
        sendJson(response, 200, { id: frame.id, name: frame.name, createdAt: frame.createdAt, updatedAt: frame.updatedAt })
      } else {
        sendJson(response, 200, getFields(decodeURIComponent(tabId), tab, frame))
      }
    }
    return
  }
  if (pathname === '/api/actions' && request.method === 'POST') {
    const action = await readBody(request)
    const result = await queueAction(action)
    sendJson(response, 200, result)
    return
  }
  sendJson(response, 404, { error: 'API route not found.' })
}

async function loadDatabase() {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(DATA_FILE, 'utf8'))
    if (!parsed || !Array.isArray(parsed.tabs)) throw new Error('The JSON data file must contain a tabs array.')
    return parsed
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const initialData = { tabs: [] }
    await persist(initialData)
    return initialData
  }
}

async function start() {
  database = await loadDatabase()
  const server = http.createServer((request, response) => {
    handleRequest(request, response).catch(error => {
      const status = error.status || 500
      if (status >= 500) console.error('Request failed:', error)
      if (!response.headersSent) sendJson(response, status, { error: error.message || 'Internal server error.' })
      else response.destroy(error)
    })
  })
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`MyDigitalWorld JSON server listening on http://127.0.0.1:${PORT}`)
  })
}

if (require.main === module) {
  start().catch(error => {
    console.error('Could not start the JSON server:', error)
    process.exitCode = 1
  })
}

module.exports = { applyAction, getFields, validateImage, findTab, findFrame }
