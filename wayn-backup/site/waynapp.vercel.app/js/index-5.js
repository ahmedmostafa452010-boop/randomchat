
(function(){
  var APK='/WAYN.apk', box=document.getElementById('dlalt');
  function show(){ if(box) box.classList.remove('hidden'); }
  var x=document.getElementById('dlaltx');
  if(x) x.addEventListener('click', function(){ box.classList.add('hidden'); });
  var links=document.querySelectorAll('a[href="/WAYN.apk"]');
  for(var i=0;i<links.length;i++){
    (function(a){
      a.addEventListener('click', function(e){
        if(a.getAttribute('data-ok')==='1') return;          // second tap: let it through
        e.preventDefault();
        var done=false;
        var t=setTimeout(function(){ if(!done){ done=true; a.setAttribute('data-ok','1'); location.href=APK; } }, 2500);
        fetch(APK,{method:'HEAD',cache:'no-store'}).then(function(r){
          if(done) return; done=true; clearTimeout(t);
          if(r.status===403 || r.headers.get('x-vercel-mitigated')){ show(); }
          else { a.setAttribute('data-ok','1'); location.href=APK; }
        }).catch(function(){
          if(done) return; done=true; clearTimeout(t);
          a.setAttribute('data-ok','1'); location.href=APK;     // probe failed: never block the download
        });
      });
    })(links[i]);
  }
})();
