/* Offline tiles for FindPhone: every tile the map shows is kept in IndexedDB, so a place he has
   already looked at (or saved) still draws with no internet. No external library, no account. */
(function(){
  var DB = 'fp-tiles', STORE = 't', dbp = null;

  function db(){
    if (dbp) return dbp;
    dbp = new Promise(function(res, rej){
      try {
        var r = indexedDB.open(DB, 1);
        r.onupgradeneeded = function(){ try { r.result.createObjectStore(STORE); } catch(e) { } };
        r.onsuccess = function(){ res(r.result); };
        r.onerror = function(){ rej(r.error); };
      } catch(e) { rej(e); }
    });
    return dbp;
  }

  function get(key){
    return db().then(function(d){
      return new Promise(function(res){
        try {
          var tx = d.transaction(STORE, 'readonly').objectStore(STORE).get(key);
          tx.onsuccess = function(){ res(tx.result || null); };
          tx.onerror = function(){ res(null); };
        } catch(e) { res(null); }
      });
    });
  }

  function put(key, blob){
    return db().then(function(d){
      return new Promise(function(res){
        try {
          var tx = d.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).put(blob, key);
          tx.oncomplete = function(){ res(true); };
          tx.onerror = function(){ res(false); };
        } catch(e) { res(false); }
      });
    });
  }

  function count(){
    return db().then(function(d){
      return new Promise(function(res){
        try {
          var tx = d.transaction(STORE, 'readonly').objectStore(STORE).count();
          tx.onsuccess = function(){ res(tx.result || 0); };
          tx.onerror = function(){ res(0); };
        } catch(e) { res(0); }
      });
    });
  }

  function clear(){
    return db().then(function(d){
      return new Promise(function(res){
        try {
          var tx = d.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).clear();
          tx.oncomplete = function(){ res(true); };
          tx.onerror = function(){ res(false); };
        } catch(e) { res(false); }
      });
    });
  }

  // Esri's street tiles: they serve apps directly (OSM's own servers refuse the app's requests).
  function url(z, x, y){ return 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/' + z + '/' + y + '/' + x; }

  /* One tile: from the store when we have it, from the network otherwise (and then it is stored).
     A failed fetch is retried twice with a short wait, because a weak connection drops single tiles. */
  function tile(z, x, y, attempt){
    var key = 'e1/' + z + '/' + x + '/' + y;   // new provider: old cached tiles are ignored
    var tries = attempt || 0;
    return get(key).then(function(blob){
      if (blob) return URL.createObjectURL(blob);
      return fetch(url(z, x, y), {mode:'cors', cache:'force-cache'}).then(function(r){
        if (!r.ok) throw new Error('http ' + r.status);
        return r.blob();
      }).then(function(b){
        put(key, b);
        return URL.createObjectURL(b);
      }).catch(function(e){
        if (tries >= 2) throw e;
        return new Promise(function(res){ setTimeout(res, 400 + 500 * tries); })
          .then(function(){ return tile(z, x, y, tries + 1); });
      });
    });
  }

  /* When the tiles will not come down (weak network, or the tile server refusing), say so on the map
     itself and offer a retry. The pin and the trail are drawn by the page and stay visible without tiles. */
  function tileNote(layer, ok){
    try {
      var map = layer._map;
      if (!map) return;
      var box = map.getContainer();
      var el = box.querySelector('.fptilewarn');
      if (ok) { if (el && el.parentNode) el.parentNode.removeChild(el); return; }
      if (layer._fpbad < 6 || el) return;
      el = document.createElement('div');
      el.className = 'fptilewarn';
      el.setAttribute('dir', 'rtl');
      el.style.cssText = 'position:absolute;left:10px;right:10px;bottom:10px;z-index:800;background:#FFF7E6;' +
        'color:#7A4B00;border:1px solid #F2D08A;border-radius:12px;padding:9px 12px;' +
        'font:13px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.14)';
      var t = document.createElement('div');
      t.textContent = 'صور الخريطة مش بتنزل — النت ضعيف أو سيرفر الخرايط رافض. النقطة والخط مرسومين، بس من غير خلفية.';
      el.appendChild(t);
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = 'جرب تنزّل الصور تاني';
      b.style.cssText = 'margin-top:8px;background:#3A78F0;color:#fff;border:0;border-radius:100px;' +
        'padding:7px 14px;font-family:inherit;font-size:13px';
      b.onclick = function(){
        layer._fpbad = 0; layer._fpok = 0;
        if (el.parentNode) el.parentNode.removeChild(el);
        try { layer.redraw(); } catch(e) { }
      };
      el.appendChild(b);
      box.appendChild(el);
    } catch(e) { }
  }

  var Layer = L.TileLayer.extend({
    createTile: function(coords, done){
      var img = document.createElement('img');
      img.setAttribute('role', 'presentation');
      img.alt = '';
      var self = this;
      if (typeof self._fpok !== 'number') { self._fpok = 0; self._fpbad = 0; }
      tile(coords.z, coords.x, coords.y).then(function(u){
        img.onload = function(){ self._fpok++; self._fpbad = 0; tileNote(self, true); setTimeout(function(){ URL.revokeObjectURL(u); }, 4000); done(null, img); };
        img.onerror = function(){ self._fpbad++; tileNote(self, false); done(new Error('tile'), img); };
        img.src = u;
      }, function(){
        // offline and never seen: let Leaflet know, and say it on the map
        self._fpbad++;
        tileNote(self, false);
        done(new Error('tile'), img);
      });
      return img;
    }
  });

  /* Saves what is on screen now, at this zoom and two levels deeper, so it survives a dead network. */
  function saveArea(map, onProgress){
    var z = map.getZoom();
    var b = map.getBounds();
    var jobs = [];
    for (var lvl = z; lvl <= Math.min(z + 2, 18); lvl++) {
      var nw = b.getNorthWest(), se = b.getSouthEast();
      var n = Math.pow(2, lvl);
      var x0 = Math.floor((nw.lng + 180) / 360 * n);
      var x1 = Math.floor((se.lng + 180) / 360 * n);
      var lat2y = function(lat){ var r = lat * Math.PI / 180; return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n); };
      var y0 = lat2y(nw.lat), y1 = lat2y(se.lat);
      for (var x = x0; x <= x1; x++) for (var y = y0; y <= y1; y++) jobs.push([lvl, x, y]);
    }
    var total = Math.min(jobs.length, 400);
    var done = 0;
    return new Promise(function(res){
      if (!jobs.length) { res({total:0, saved:0}); return; }
      var saved = 0;
      var idx = 0;
      function next(){
        if (idx >= total) { res({total:total, saved:saved}); return; }
        var j = jobs[idx++];
        var key = j[0] + '/' + j[1] + '/' + j[2];
        get(key).then(function(have){
          if (have) { saved++; return; }
          return fetch(url(j[0], j[1], j[2]), {mode:'cors'}).then(function(r){
            if (!r.ok) throw new Error('http');
            return r.blob();
          }).then(function(b){ return put(key, b); }).then(function(){ saved++; });
        }).catch(function(){ }).then(function(){ done++; tick(); });
      }
      function tick(){
        if (onProgress) { try { onProgress(done, total); } catch(e) { } }
        setTimeout(next, 40);
      }
      next();
    });
  }


  /* ---- all of Egypt, kept on the phone ---- */
  /* Coarse outline of Egypt (lon,lat), mainland plus Sinai plus the eastern desert down to 22N. */
  var EG = [[25.15,31.62],[26.10,31.50],[27.20,31.35],[28.30,31.20],[29.40,31.05],[30.20,31.35],
            [31.20,31.55],[32.10,31.35],[32.90,31.15],[33.60,31.20],[34.25,31.32],[34.60,31.10],
            [34.90,29.50],[34.65,29.10],[34.35,28.20],[34.25,27.72],[33.80,27.25],[34.25,26.10],
            [34.90,25.07],[35.60,24.20],[36.90,22.00],[25.00,22.00],[25.00,29.40]];

  function inEg(lat, lon){
    var c = false;
    for (var i = 0, j = EG.length - 1; i < EG.length; j = i++) {
      var xi = EG[i][0], yi = EG[i][1], xj = EG[j][0], yj = EG[j][1];
      if (((yi > lat) != (yj > lat)) && (lon < (xj - xi) * (lat - yi) / (yj - yi) + xi)) c = !c;
    }
    return c;
  }
  function latTile(lat, n){
    var r = lat * Math.PI / 180;
    return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n;
  }
  function latOfTile(y, n){
    var m = Math.PI * (1 - 2 * y / n);
    return Math.atan(Math.sinh(m)) * 180 / Math.PI;
  }

  /* Every tile of Egypt between two zoom levels, clipped to the outline so Libya, Sudan and the
     Red Sea do not come along. */
  function egJobs(zmin, zmax){
    var jobs = [];
    for (var z = zmin; z <= zmax; z++) {
      var n = Math.pow(2, z);
      var x0 = Math.floor((24.6 + 180) / 360 * n), x1 = Math.floor((37.0 + 180) / 360 * n);
      var y0 = Math.floor(latTile(31.7, n)), y1 = Math.floor(latTile(22.0, n));
      for (var x = x0; x <= x1; x++) {
        for (var y = y0; y <= y1; y++) {
          var s = latOfTile(y + 1, n), nn = latOfTile(y, n);
          var w = x / n * 360 - 180, e = (x + 1) / n * 360 - 180;
          if (inEg((s + nn) / 2, (w + e) / 2) || inEg(nn, w) || inEg(s, e) || inEg(nn, e) || inEg(s, w)) {
            jobs.push([z, x, y]);
          }
        }
      }
    }
    return jobs;
  }

  /* Measured average bytes per tile over Egypt: the desert tiles are near empty, the city tiles are
     heavy, so these are the averages, not a guess at one tile. */
  var AVG = {5: 15000, 6: 14000, 7: 9600, 8: 4600, 9: 5600, 10: 5400, 11: 1400, 12: 1400, 13: 2400, 14: 2400};

  function estimate(jobs){
    var b = 0;
    for (var i = 0; i < jobs.length; i++) b += (AVG[jobs[i][0]] || 3000);
    return b;
  }

  /* Downloads the list, two at a time, and skips whatever is already stored, so stopping and coming
     back later simply carries on. */
  function download(jobs, onProgress, ctl){
    var total = jobs.length, done = 0, saved = 0, failed = 0, idx = 0, active = 0, CONC = 2;
    return new Promise(function(res){
      function finish(){ res({total: total, done: done, saved: saved, failed: failed}); }
      function pump(){
        if (ctl && ctl.stopped) { if (active === 0) finish(); return; }
        while (active < CONC && idx < total) { active++; one(jobs[idx++]); }
        if (idx >= total && active === 0) finish();
      }
      function one(j){
        var key = j[0] + '/' + j[1] + '/' + j[2];
        get(key).then(function(have){
          if (have) { saved++; return; }
          return fetch(url(j[0], j[1], j[2]), {mode: 'cors'}).then(function(r){
            if (!r.ok) throw new Error('http ' + r.status);
            return r.blob();
          }).then(function(b){ return put(key, b); }).then(function(ok){ if (ok) saved++; else failed++; });
        }).catch(function(){ failed++; }).then(function(){
          active--; done++;
          if (onProgress) { try { onProgress(done, total, saved, failed); } catch(e) { } }
          setTimeout(pump, 90);
        });
      }
      pump();
    });
  }

  window.FPTiles = { layer: function(){ return new Layer('', {maxZoom:19, attribution:'© Esri, HERE, Garmin, © OpenStreetMap', crossOrigin:true}); },
                     saveArea: saveArea, count: count, clear: clear,
                     egJobs: egJobs, estimate: estimate, download: download, inEgypt: inEg };
})();
