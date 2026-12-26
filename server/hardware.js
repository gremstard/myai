// Asks the small root service (hardware/myai_hw.py) about fans and lights.
import net from 'node:net';
import { HttpError } from './http.js';

const SOCKET = process.env.MYAI_HW_SOCKET || '/run/myai-hw/sock';

export function hardware(request = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(SOCKET, () => socket.write(`${JSON.stringify(request)}\n`));
    let text = '';
    const missing = () => reject(new HttpError(503, 'Fan and light control isn\'t running. On the PC, see: systemctl status myai-hw'));
    socket.setTimeout(6000, () => socket.destroy(new Error('timeout')));
    socket.setEncoding('utf8').on('data', (d) => { text += d; });
    socket.on('error', missing);
    socket.on('end', () => {
      try {
        const reply = JSON.parse(text);
        if (reply.error) reject(new HttpError(400, reply.error)); else resolve(reply);
      } catch { missing(); }
    });
  });
}
