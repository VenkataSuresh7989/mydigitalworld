const { spawn } = require('child_process')
const path = require('path')

const root = path.join(__dirname, '..')
const server = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
  cwd: root,
  stdio: 'inherit',
  env: process.env
})
const frontend = spawn(process.execPath, [
  path.join(root, 'node_modules', '@vue', 'cli-service', 'bin', 'vue-cli-service.js'),
  'serve'
], {
  cwd: root,
  stdio: 'inherit',
  env: process.env
})

let stopping = false

function stop(code) {
  if (stopping) return
  stopping = true
  if (server.exitCode === null) server.kill()
  if (frontend.exitCode === null) frontend.kill()
  process.exitCode = code
}

server.on('error', error => {
  console.error('Could not start JSON server:', error)
  stop(1)
})
frontend.on('error', error => {
  console.error('Could not start Vue development server:', error)
  stop(1)
})
server.on('exit', code => stop(code || 0))
frontend.on('exit', code => stop(code || 0))
process.on('SIGINT', () => stop(0))
process.on('SIGTERM', () => stop(0))
