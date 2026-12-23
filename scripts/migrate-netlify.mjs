import { readFile } from 'node:fs/promises'
import { getStore } from '@netlify/blobs'

const sourcePath = process.argv[2] || 'server/data/database.json'
const replaceExisting = process.argv.includes('--replace')
const siteID = process.env.NETLIFY_SITE_ID
const token = process.env.NETLIFY_AUTH_TOKEN

if (!siteID || !token) {
  throw new Error('Set NETLIFY_SITE_ID and NETLIFY_AUTH_TOKEN before running the migration.')
}

const database = JSON.parse(await readFile(sourcePath, 'utf8'))
if (!database || !Array.isArray(database.tabs)) {
  throw new Error('The source JSON file must contain a tabs array.')
}

const store = getStore('mydigitalworld', { siteID, token })
const existing = await store.get('database')
if (existing && !replaceExisting) {
  throw new Error('Netlify already has app data. Pass --replace only if you intend to overwrite it.')
}

let imageCount = 0
for (const tab of database.tabs) {
  for (const image of tab.images || []) {
    if (typeof image.data !== 'string' || typeof image.id !== 'string') {
      throw new Error(`Image data is invalid in tab ${tab.id}.`)
    }
    await store.set(
      `images/${tab.id}/${image.id}`,
      Buffer.from(image.data, 'base64'),
      { metadata: { name: image.name || '', contentType: image.contentType || 'application/octet-stream' } }
    )
    delete image.data
    imageCount += 1
  }
}

await store.setJSON('database', database)
console.log(`Imported ${database.tabs.length} tab(s) and ${imageCount} image(s) to Netlify Blobs.`)
