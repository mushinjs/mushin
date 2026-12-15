import { once } from 'node:events'
import type { Server } from 'node:http'

// Fetch's bad-port list above 1023. A custom OS ephemeral range can include these.
const blocked = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

export function usablePort(port: number) {
  return port >= 1024 && !blocked.has(port)
}

export async function listenLoopback(server: Server) {
  for (let attempt = 0; attempt < 10; attempt++) {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (address && typeof address !== 'string' && usablePort(address.port)) return address.port
    const closed = once(server, 'close')
    server.close()
    await closed
  }
  throw new Error('No browser-compatible loopback port available')
}
