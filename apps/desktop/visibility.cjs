const {ipcRenderer}=require('electron');

ipcRenderer.on('monitor-window-hidden',(_event,hidden)=>{
  if(typeof hidden!=='boolean'||!document.documentElement)return;
  document.documentElement.toggleAttribute('data-monitor-hidden',hidden);
  document.dispatchEvent(new Event('visibilitychange'));
});
