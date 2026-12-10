/**
 * Maryam Atelier — Pembuat foto sampel (demo) tanpa aset eksternal.
 * Digambar murni di canvas agar tombol "Coba Foto Sampel" tetap 1-klik.
 */

export function createSamplePortraitBlob() {
  const c = document.createElement('canvas');
  c.width = 1200;
  c.height = 1500;
  const ctx = c.getContext('2d');

  // Latar studio hangat
  const bg = ctx.createLinearGradient(0, 0, 1200, 1500);
  bg.addColorStop(0, '#E8DDD0');
  bg.addColorStop(0.55, '#D2BFA9');
  bg.addColorStop(1, '#8D735B');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 1200, 1500);

  // Jendela cahaya lembut
  const glow = ctx.createRadialGradient(340, 320, 40, 340, 320, 650);
  glow.addColorStop(0, 'rgba(255, 246, 232, 0.85)');
  glow.addColorStop(1, 'rgba(255, 246, 232, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, 1200, 1500);

  // Siluet objek potret editorial (wajah, leher, tangan & busana hijau sage untuk uji isolasi kulit)
  // Leher & bahu kulit
  ctx.fillStyle = '#D9AA8B';
  ctx.beginPath();
  ctx.roundRect(538, 760, 124, 170, 42);
  ctx.fill();

  // Busana kain sage editorial (bukan kulit — harus tetap utuh saat Skin Studio diubah)
  ctx.fillStyle = '#2E5248';
  ctx.beginPath();
  ctx.ellipse(600, 1320, 340, 420, 0, Math.PI, Math.PI * 2);
  ctx.fill();

  // Kerah/aksen kain krem netral
  ctx.fillStyle = '#EFE9DF';
  ctx.beginPath();
  ctx.ellipse(600, 960, 110, 56, 0, 0, Math.PI);
  ctx.fill();

  // Lengan & tangan kiri/kanan (kulit)
  ctx.fillStyle = '#DDB092';
  ctx.beginPath();
  ctx.ellipse(395, 1140, 52, 115, 0.25, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(805, 1140, 52, 115, -0.25, 0, Math.PI * 2);
  ctx.fill();

  // Wajah
  ctx.fillStyle = '#E0B496';
  ctx.beginPath();
  ctx.ellipse(600, 620, 155, 195, 0, 0, Math.PI * 2);
  ctx.fill();

  // Rona pipi halus alami
  const cheek = ctx.createRadialGradient(535, 650, 8, 535, 650, 58);
  cheek.addColorStop(0, 'rgba(218, 128, 112, 0.28)');
  cheek.addColorStop(1, 'rgba(218, 128, 112, 0)');
  ctx.fillStyle = cheek;
  ctx.fillRect(460, 580, 150, 150);

  // Rambut gelap
  ctx.fillStyle = '#2B221E';
  ctx.beginPath();
  ctx.ellipse(600, 470, 165, 110, 0, Math.PI, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = 'rgba(255,255,255,0.65)';
  ctx.font = '500 28px Georgia, serif';
  ctx.textAlign = 'center';
  ctx.fillText('MARYAM ATELIER · SAMPLE STUDIO', 600, 1430);

  return new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', 0.94));
}
