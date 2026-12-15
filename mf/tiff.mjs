/* Lecteur GeoTIFF minimal pour les réponses WCS de Météo-France : non compressé, une bande,
   flottants 32 ou 64 bits (ou entiers), en bandes (strips) ou en tuiles, petit ou grand boutiste.
   Renvoie {w, h, data, lat0, lon0, dlat, dlon, nodata} où (lat0, lon0) est le coin haut gauche
   du premier pixel et dlat est négatif quand les lignes vont du nord au sud. */
export function readTiff(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const le = buf[0] === 0x49;
  if (!(le || buf[0] === 0x4d)) throw new Error("pas un TIFF : " + buf.slice(0, 80).toString("utf8").replace(/\s+/g, " "));
  const u16 = o => dv.getUint16(o, le), u32 = o => dv.getUint32(o, le);
  if (u16(2) === 43) throw new Error("BigTIFF non géré");
  const ifd = u32(4), n = u16(ifd), tags = {};
  const SZ = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8};
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + k * 12, tag = u16(e), type = u16(e + 2), cnt = u32(e + 4);
    const size = (SZ[type] || 1) * cnt, off = size <= 4 ? e + 8 : u32(e + 8), vals = [];
    for (let i = 0; i < cnt; i++) {
      const o = off + i * (SZ[type] || 1);
      vals.push(type === 3 ? u16(o) : type === 4 ? u32(o) : type === 12 ? dv.getFloat64(o, le) : type === 11 ? dv.getFloat32(o, le)
        : type === 8 ? dv.getInt16(o, le) : type === 9 ? dv.getInt32(o, le) : type === 16 ? Number(dv.getBigUint64(o, le)) : buf[o]);
    }
    tags[tag] = type === 2 ? Buffer.from(vals).toString("latin1").replace(/\0+$/, "") : vals;
  }
  const w = tags[256][0], h = tags[257][0], bits = (tags[258] || [8])[0], comp = (tags[259] || [1])[0];
  const fmt = (tags[339] || [1])[0], spp = (tags[277] || [1])[0];
  if (comp !== 1) throw new Error("TIFF compressé (méthode " + comp + ") non géré");
  if (spp !== 1) throw new Error("TIFF à " + spp + " bandes non géré");
  const bps = bits / 8;
  const read = o => fmt === 3 ? (bits === 64 ? dv.getFloat64(o, le) : dv.getFloat32(o, le))
    : fmt === 2 ? (bits === 32 ? dv.getInt32(o, le) : bits === 16 ? dv.getInt16(o, le) : dv.getInt8(o))
    : (bits === 32 ? u32(o) : bits === 16 ? u16(o) : buf[o]);
  const data = new Float64Array(w * h);
  if (tags[324]) {
    const tw = tags[322][0], th = tags[323][0], across = Math.ceil(w / tw);
    tags[324].forEach((off, t) => {
      const ty = Math.floor(t / across), tx = t % across;
      for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
        const X = tx * tw + x, Y = ty * th + y; if (X >= w || Y >= h) continue;
        data[Y * w + X] = read(off + (y * tw + x) * bps);
      }
    });
  } else {
    const rps = (tags[278] || [h])[0];
    tags[273].forEach((off, s) => {
      for (let y = 0; y < rps; y++) { const Y = s * rps + y; if (Y >= h) break;
        for (let x = 0; x < w; x++) data[Y * w + x] = read(off + (y * w + x) * bps); }
    });
  }
  const sc = tags[33550], tp = tags[33922];
  if (!sc || !tp) throw new Error("GeoTIFF sans géoréférencement");
  let lon0 = tp[3] - tp[0] * sc[0], lat0 = tp[4] + tp[1] * sc[1];
  const dlon = sc[0], dlat = -sc[1];
  /* GTRasterTypeGeoKey (1025) = 2 : le point d'attache est le centre du pixel. */
  const gk = tags[34735];
  if (gk) for (let i = 4; i + 3 < gk.length; i += 4) if (gk[i] === 1025 && gk[i + 3] === 2) { lon0 -= dlon / 2; lat0 -= dlat / 2; }
  const nd = tags[42113] != null ? parseFloat(tags[42113]) : null;
  return {w, h, data, lat0, lon0, dlat, dlon, nodata: isFinite(nd) ? nd : null};
}
