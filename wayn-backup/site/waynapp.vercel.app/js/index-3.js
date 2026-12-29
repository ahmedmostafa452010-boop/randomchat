
(function(){
  var d=document.getElementById('drawer'),b=document.getElementById('mapbtn'),
      c=document.getElementById('dclose'),s=document.getElementById('scrim');
  if(!d) return;
  function open(){d.classList.add('open');document.body.classList.add('lock');d.setAttribute('aria-hidden','false');
    window.__waynPanelOpened=true;
    try{window.dispatchEvent(new Event('wayn-panel-open'));}catch(e){} }
  function close(){d.classList.remove('open');document.body.classList.remove('lock');d.setAttribute('aria-hidden','true');}
  if(b) b.addEventListener('click',open);
  if(c) c.addEventListener('click',close);
  if(s) s.addEventListener('click',close);
  document.addEventListener('keydown',function(e){if(e.key==='Escape')close();});
})();
