'use client';

import dynamic from 'next/dynamic';
import {Component,useEffect,useRef,useState,useSyncExternalStore,type ReactNode} from 'react';
import {getMascotPortrait,getServerPortrait,subscribePortrait} from './portrait';
import './mascot.css';
import {uiHidden} from '../client';

const query = '(prefers-reduced-motion: reduce)';
function subscribeMotion(callback:()=>void) {
  const media=window.matchMedia(query);
  media.addEventListener('change',callback);
  return ()=>media.removeEventListener('change',callback);
}
function Portrait({mode='IDLE'}:{mode?:string}) {
  const image=useSyncExternalStore(subscribePortrait,getMascotPortrait,getServerPortrait);
  return <span className="robot-avatar robot-fallback" data-expression={mode}>
    {image ? <img src={image} alt="" className="mascot-portrait"/> : <i className="avatar-body"><i/><i/></i>}
  </span>;
}
const Scene=dynamic(()=>import('./scene'),{ssr:false,loading:()=> <Portrait/>});
class SceneBoundary extends Component<{fallback:ReactNode;children:ReactNode},{failed:boolean}> {
  state={failed:false};
  static getDerivedStateFromError() {return {failed:true};}
  render() {return this.state.failed?this.props.fallback:this.props.children;}
}
export function Mascot({mode='IDLE',cue,reduced=false}:{mode?:string;cue?:number;reduced?:boolean}) {
  const still=useSyncExternalStore(subscribeMotion,()=>window.matchMedia(query).matches,()=>false)||reduced;
  const stage=useRef<HTMLDivElement>(null);
  const [visible,setVisible]=useState(false);
  useEffect(()=>{
    if (!stage.current) return;
    let intersects=!window.IntersectionObserver;
    const update=()=>setVisible(intersects&&!uiHidden());
    const observer=window.IntersectionObserver?new IntersectionObserver(([entry])=>{intersects=entry.isIntersecting;update();}):null;
    observer?.observe(stage.current);
    document.addEventListener('visibilitychange',update);
    update();
    return ()=>{observer?.disconnect();document.removeEventListener('visibilitychange',update);};
  },[]);
  const fallback=<Portrait mode={mode}/>;
  return <div ref={stage} className="robot-stage" aria-hidden="true" data-reduced={still||!visible} data-robot-mode={mode}>
    <span className="robot-shadow"/>
    {visible?<SceneBoundary fallback={fallback}><Scene mode={mode} visible={visible} still={still} cue={cue} fallback={fallback}/></SceneBoundary>:fallback}
  </div>;
}
