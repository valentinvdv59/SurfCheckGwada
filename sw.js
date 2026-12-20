/* Surf Check service worker : l'app s'ouvre même sans réseau. La météo n'est jamais mise en cache ici
   (engine.js garde le dernier chargement dans le téléphone). */
const V="sc-202612151507";
const SHELL=["./","en.html","manifest.webmanifest","assets/icon-192.png","assets/icon-512.png","assets/icon-180.png"];
self.addEventListener("install",e=>{e.waitUntil(caches.open(V).then(c=>c.addAll(SHELL)).then(()=>self.skipWaiting()))});
self.addEventListener("activate",e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==V).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener("fetch",e=>{const u=new URL(e.request.url);
  if(e.request.method!=="GET"||u.origin!==location.origin)return;
  if(u.pathname.indexOf("/anniv/")>=0||u.pathname.indexOf("/gta6/")>=0)return; /* liste anniversaire : jamais en cache, pour ne pas toucher Surf Check */
  const isPage=e.request.mode==="navigate";
  if(isPage){e.respondWith(fetch(e.request).then(r=>{const c=r.clone();caches.open(V).then(x=>x.put("./",c));return r}).catch(()=>caches.match("./")));return}
  e.respondWith(caches.match(e.request).then(hit=>hit||fetch(e.request).then(r=>{if(r.ok){const c=r.clone();caches.open(V).then(x=>x.put(e.request,c))}return r})));
});
