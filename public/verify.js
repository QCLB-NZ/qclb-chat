import qrcode from './vendor/qrcode.js';

// Direction matters. A screenshot of your own code cannot verify your peer.
export function identityCode(from, fp, to, peerFp) {
  return JSON.stringify(['qclb/verify/v1', from, fp, to, peerFp]);
}

export function drawCode(canvas, text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const size = qr.getModuleCount();
  const scale = 8;
  canvas.width = canvas.height = (size + 8) * scale;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'black';
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (qr.isDark(row, col)) ctx.fillRect((col + 4) * scale, (row + 4) * scale, scale, scale);
    }
  }
}

export async function readCode(file) {
  if (!['image/png','image/jpeg','image/webp'].includes(file.type) || file.size > 12 * 1024 ** 2)
    throw new Error('请选择 12 MiB 以内的 PNG、JPEG 或 WebP 图片');
  await import('./vendor/jsQR.js');
  const bitmap = await createImageBitmap(file);
  try {
    const ratio = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    const w = canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
    const h = canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, w, h);
    const result = self.jsQR(ctx.getImageData(0, 0, w, h).data, w, h);
    if (!result) throw new Error('未识别到二维码，请拍清楚完整的方码和白边');
    return result.data;
  } finally {
    bitmap.close();
  }
}
