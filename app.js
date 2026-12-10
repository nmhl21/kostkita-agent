/* KostKita — site data + UI wiring. Plain static site, no build step.
 * Room data is fictional demo data for the hackathon (Makassar kost market).
 */
'use strict';

import { boot } from './runtime/runtime.js';
import { createActions } from './runtime/site-actions.js';

export const ROOMS = [
  { id: 'melati', name: 'Kost Melati', type: 'Putri', price: 850000, size: '3x4 m', facilities: ['WiFi', 'Kamar mandi dalam', 'Dapur bersama', 'CCTV'], available: true, distance: '5 mnt ke UNHAS' },
  { id: 'flamboyan', name: 'Kost Flamboyan', type: 'Putra', price: 650000, size: '3x3 m', facilities: ['WiFi', 'Parkir motor'], available: true, distance: '10 mnt ke UNM' },
  { id: 'anggrek', name: 'Kost Anggrek', type: 'Campur', price: 1200000, size: '4x4 m', facilities: ['AC', 'WiFi', 'Kamar mandi dalam', 'Laundry'], available: true, distance: '3 mnt ke UIN' },
  { id: 'kenanga', name: 'Kost Kenanga', type: 'Putri', price: 750000, size: '3x3.5 m', facilities: ['WiFi', 'CCTV'], available: false, distance: '8 mnt ke UNHAS' },
  { id: 'cempaka', name: 'Kost Cempaka', type: 'Putra', price: 550000, size: '3x3 m', facilities: ['Parkir luas'], available: true, distance: '15 mnt ke Politeknik' },
  { id: 'dahlia', name: 'Kost Dahlia', type: 'Campur', price: 950000, size: '3.5x4 m', facilities: ['AC', 'WiFi', 'Dapur bersama'], available: true, distance: '7 mnt ke UNM' },
];

const BOOKINGS_KEY = 'kostkita.bookings.v1';

const store = {
  bookings: JSON.parse(localStorage.getItem(BOOKINGS_KEY) || '[]'),
  save() { localStorage.setItem(BOOKINGS_KEY, JSON.stringify(this.bookings)); },
  getState() {
    return { rooms: ROOMS, bookings: this.bookings, note: 'Harga per bulan (IDR). Data demo untuk hackathon.' };
  },
  bookViewing({ room_id, visitor_name, date }) {
    const room = ROOMS.find((r) => r.id === room_id);
    if (!room) throw new Error(`room "${room_id}" tidak ditemukan`);
    if (!room.available) throw new Error(`${room.name} sedang penuh — tidak bisa dibooking`);
    const ref = `KK-${String(this.bookings.length + 1).padStart(4, '0')}`;
    const booking = { ref, room_id, room: room.name, visitor_name, date, status: 'confirmed', created_at: new Date().toISOString() };
    this.bookings.push(booking);
    this.save();
    renderBookings();
    return { ok: true, ref, room: room.name, visitor_name, date, message: `Booking lihat ${room.name} pada ${date} berhasil. Referensi: ${ref}. Tunjukkan referensi ini saat datang.` };
  },
  cancelBooking(ref) {
    const b = this.bookings.find((x) => x.ref === ref);
    if (!b) throw new Error(`booking "${ref}" tidak ditemukan`);
    if (b.status === 'cancelled') throw new Error(`booking "${ref}" sudah dibatalkan`);
    b.status = 'cancelled';
    this.save();
    renderBookings();
    return { ok: true, ref, message: `Booking ${ref} (${b.room}, ${b.date}) dibatalkan.` };
  },
};

const money = (n) => `Rp ${n.toLocaleString('id-ID')}`;

function renderRooms() {
  const list = document.getElementById('room-list');
  list.innerHTML = '';
  for (const r of ROOMS) {
    const card = document.createElement('article');
    card.className = 'room-card';
    card.innerHTML = `
      <h3>${r.name} <span class="badge ${r.available ? 'ok' : 'full'}">${r.available ? 'Tersedia' : 'Penuh'}</span></h3>
      <p class="price">${money(r.price)}<span>/bulan</span></p>
      <p>${r.type} · ${r.size} · ${r.distance}</p>
      <p class="facilities">${r.facilities.join(' · ')}</p>`;
    list.append(card);
  }
  const sel = document.getElementById('bk-room');
  sel.innerHTML = ROOMS.filter((r) => r.available).map((r) => `<option value="${r.id}">${r.name} — ${money(r.price)}/bln</option>`).join('');
}

function renderBookings() {
  const box = document.getElementById('booking-list');
  if (!store.bookings.length) { box.innerHTML = '<p>Belum ada booking.</p>'; return; }
  box.innerHTML = '<ul>' + store.bookings.map((b) =>
    `<li><strong>${b.ref}</strong> — ${b.room} — ${b.date} — ${b.visitor_name} — ${b.status === 'confirmed' ? 'Terkonfirmasi' : 'Dibatalkan'}</li>`).join('') + '</ul>';
}

document.getElementById('booking-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const room_id = document.getElementById('bk-room').value;
  const visitor_name = document.getElementById('bk-name').value.trim();
  const date = document.getElementById('bk-date').value;
  const out = document.getElementById('booking-result');
  if (!visitor_name || !date) { out.textContent = 'Isi nama dan tanggal dulu.'; return; }
  try {
    const receipt = store.bookViewing({ room_id, visitor_name, date });
    out.textContent = receipt.message;
  } catch (err) {
    out.textContent = `Gagal: ${err.message}`;
  }
});

renderRooms();
renderBookings();

const actions = createActions(store);
boot(document.getElementById('agent-mount'), {
  getSiteState: () => store.getState(),
  actions,
  onLog: () => {},
});
