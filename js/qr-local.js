// Local QR rendering. The event URL never leaves the browser.
// The vendored qrcode-generator scripts expose window.qrcode.

export function renderQrToImage(imageElement, text) {
  if (!imageElement || typeof window.qrcode !== 'function') return false;
  try {
    const qr = window.qrcode(0, 'M');
    qr.addData(String(text), 'Byte');
    qr.make();
    imageElement.src = qr.createDataURL(6, 24);
    return true;
  } catch (error) {
    console.error('Local QR generation failed', error);
    imageElement.removeAttribute('src');
    imageElement.alt = 'No se pudo generar el código QR';
    return false;
  }
}
