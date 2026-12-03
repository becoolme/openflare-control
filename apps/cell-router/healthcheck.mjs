// Compose healthcheck: the process is alive and its listener accepts TCP.
// There is deliberately no HTTP health endpoint on the data path — every
// request host is tenant routing input, and a magic intercepted path would
// be a tenant-visible special case.
import net from 'node:net'
const socket = net.connect({ host: '127.0.0.1', port: Number(process.env.PORT ?? 8791) })
socket.once('connect', () => {
  socket.destroy()
  process.exit(0)
})
socket.once('error', () => process.exit(1))
setTimeout(() => process.exit(1), 2000).unref()
