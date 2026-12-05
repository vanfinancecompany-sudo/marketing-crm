import { useEffect, useState } from 'react';

function number(value){const parsed=Number(value);return Number.isFinite(parsed)?parsed:0;}
function formatNumber(value){return new Intl.NumberFormat('en-GB').format(Math.round(number(value)));}
function formatPercent(value){return value==null?'n/a':`${Math.round(number(value)*1000)/10}%`;}
// Central traffic contract (lib/websiteTraffic.js): unavailable/out-of-coverage never shown as zero.
const TRAFFIC_STATUS={available:'settled',provisional:'provisional',stale:'stale',unavailable:'unavailable',outside_coverage:'outside coverage'};
function trafficShown(metric){return Boolean(metric)&&['available','provisional','stale'].includes(metric.status)&&Number.isFinite(metric.value);}
function trafficValue(metric){if(trafficShown(metric))return formatNumber(metric.value);return metric?.status==='outside_coverage'?'Outside coverage':'Unavailable';}
function trafficNote(metric,fallback){if(!metric)return fallback;const base=TRAFFIC_STATUS[metric.status]||metric.status;const reason=metric.reason==='INCOMPLETE_DAY'?'today so far':metric.reason==='VALIDATION_PERIOD'?'validation period':metric.reason==='PARTIAL_COVERAGE'?'collection began during this period':metric.reason==='BEFORE_COLLECTION_START'?'before Vercel collection began':metric.reason==='SOURCE_NOT_CONFIGURED'?'Vercel reporting not configured':metric.reason?'Vercel unavailable':'';return [base,reason].filter(Boolean).join(' · ');}
function changeLabel(value){if(value==null)return 'Daily comparison processing';const prefix=value>0?'+':'';return `${prefix}${value}% yesterday vs prior 7 days`;}

function SiteCard({site,traffic}){
 const configured=Boolean(site?.configured);
 const vercelPrimary=(traffic?.primarySource||'vercel')==='vercel';
 const visitorsToday=traffic?.periods?.today?.estimatedVisitors||null;
 const pageViewsToday=traffic?.periods?.today?.pageViews||null;
 const visitorsYesterday=traffic?.periods?.yesterday?.estimatedVisitors||null;
 const liveApplication=site?.applicationStartSource==='first_party_live'||site?.applicationCompletionSource==='first_party_live';
 const pageReaches=number(site?.liveApplicationReachesToday);
 const explicitStarts=number(site?.liveExplicitApplicationStartsToday);
 const applicationVisits=site?.key==='vanFinance' ? pageReaches : explicitStarts;
 const applicationVisitLabel=site?.key==='vanFinance'?'Application page reaches':'Application forms opened';
 const received=site?.crmConfirmedApplicationsToday;
 const receivedVerified=site?.crmApplicationsStatus==='verified';
 const applicationDetail=liveApplication
  ?`${formatNumber(explicitStarts)} deliberate starts · ${formatNumber(site.liveApplicationCompletionsToday)} browser completion sessions`
  :'Browser activity and CRM submissions are separate';
 return <article className="ga4-pipeline-card">
  <div className="ga4-pipeline-card__head">
   <div><span>{site?.label||'Website'}</span><strong>{vercelPrimary?'UK traffic · Vercel · GA4 comparison':configured?'GA4 reporting':'GA4 setup needed'}</strong></div>
   <b>{vercelPrimary?'Vercel primary':liveApplication?'GA4 + first-party':site?.source||'ga4'}</b>
  </div>
  {vercelPrimary? <div className="ga4-pipeline-metrics ga4-pipeline-metrics--vercel">
    <div><strong>{trafficValue(visitorsToday)}</strong><span>Estimated visitors today · Vercel</span><em>{trafficNote(visitorsToday,'Vercel traffic loading')}{trafficShown(pageViewsToday)?` · ${formatNumber(pageViewsToday.value)} page views`:''}</em></div>
    <div><strong>{trafficValue(visitorsYesterday)}</strong><span>Estimated visitors yesterday · Vercel</span><em>{trafficNote(visitorsYesterday,'Vercel traffic loading')}</em></div>
   </div> : null}
  {configured? <>
   <div className="ga4-pipeline-metrics">
    <div><strong>{site.usersToday>0?formatNumber(site.usersToday):'–'}</strong><span>{vercelPrimary?'GA4 users today · comparison':'Users today · provisional'}</span><em>{site.completedDayComparisonReady?`${changeLabel(site.usersVsSevenDayPct)} · yesterday ${formatNumber(site.usersYesterday)} users`:'GA4 may still be processing · no traffic-drop verdict'}</em></div>
    <div><strong>{site.sessionsToday>0?formatNumber(site.sessionsToday):'–'}</strong><span>{vercelPrimary?'GA4 sessions today · comparison':'Sessions today · provisional'}</span><em>{site.pageViewsToday>0?`${formatNumber(site.pageViewsToday)} page views` : "Today's GA4 figures may be incomplete"}</em></div>
    <div><strong>{liveApplication?formatNumber(applicationVisits):'–'}</strong><span>{liveApplication?applicationVisitLabel:'Application activity unavailable'}</span><em>{applicationDetail}</em></div>
    <div><strong>{receivedVerified?formatNumber(received):'–'}</strong><span>Applications received</span><em>{receivedVerified?'CRM-verified · repeat submissions within 60 minutes counted once':'CRM application figures temporarily unavailable'}</em></div>
   </div>
   <div className="ga4-pipeline-lists">
    <div><h4>Top pages today</h4>{(site.topPages||[]).slice(0,4).map((page)=><p key={page.path}><span>{page.path}</span><b>{formatNumber(page.views)}</b></p>)}</div>
    <div><h4>Traffic sources today</h4>{(site.sources||[]).slice(0,4).map((source)=><p key={source.source}><span>{source.source}</span><b>{formatNumber(source.sessions)}</b></p>)}</div>
   </div>
  </> : <p className="ga4-pipeline-note">{site?.message||'Add the GA4 property ID and service account credentials in Vercel to activate live reporting.'}</p>}
 </article>;
}

export default function Ga4PipelinePanel(){
 const [data,setData]=useState(null);
 const [error,setError]=useState('');
 useEffect(()=>{
  let cancelled=false;
  async function load(){
   try{
    const response=await fetch('/api/ga4-pipeline-summary',{cache:'no-store'});
    const payload=await response.json().catch(()=>({}));
    if(!response.ok||payload?.ok===false)throw new Error(payload?.message||'GA4 summary could not be loaded.');
    if(!cancelled)setData(payload);
   }catch(caught){if(!cancelled)setError(caught.message||'GA4 summary could not be loaded.');}
  }
  load();
  const id=window.setInterval(load,5*60*1000);
  return()=>{cancelled=true;window.clearInterval(id);};
 },[]);
 return <section className="panel ga4-pipeline-panel">
  <div className="section-heading">
   <div>
    <span className="eyebrow">WEBSITE TRAFFIC · VERCEL PRIMARY · GA4 COMPARISON</span>
    <h3>Daily pipeline traffic</h3>
    <p>Estimated visitors come from Vercel Web Analytics (covered public pages; not unique people, never added across sites). GA4 figures are a labelled comparison and today’s figures are provisional. CRM-confirmed applications remain separate, with repeats within 60 minutes counted once.</p>
   </div>
   <small>{data?.checkedAt?`Checked ${new Date(data.checkedAt).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'})}`:'Loading'}</small>
  </div>
  {error?<div className="notice notice--error">{error}</div>:null}
  {!error&&!data?<div className="notice">Loading GA4 pipeline stats…</div>:null}
  {data?.message?<div className="notice">{data.message}</div>:null}
  <div className="ga4-pipeline-grid">
   {(data?.sites||[]).map((site)=><SiteCard key={site.key} site={site} traffic={data?.websiteTraffic?.sites?.[site.key]||null}/>) }
  </div>
  <style>{`
   .ga4-pipeline-panel{display:grid;gap:18px}.ga4-pipeline-panel .section-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:18px}.ga4-pipeline-panel h3{margin:4px 0 6px;font-size:28px;line-height:1}.ga4-pipeline-panel p{margin:0;color:#667085}.ga4-pipeline-panel small{color:#667085;font-weight:800}.ga4-pipeline-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.ga4-pipeline-card{border:1px solid #e4e7ec;border-radius:22px;background:#fff;padding:18px;box-shadow:0 14px 40px rgba(16,24,40,.06)}.ga4-pipeline-card__head{display:flex;justify-content:space-between;gap:14px;margin-bottom:16px}.ga4-pipeline-card__head span{display:block;color:#d71920;font-size:12px;font-weight:900;letter-spacing:.08em;text-transform:uppercase}.ga4-pipeline-card__head strong{display:block;margin-top:4px;color:#101828;font-size:20px}.ga4-pipeline-card__head b{height:max-content;border-radius:999px;background:#101828;color:#fff;padding:6px 10px;font-size:11px;text-transform:uppercase}.ga4-pipeline-metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.ga4-pipeline-metrics--vercel{margin-bottom:10px}.ga4-pipeline-metrics--vercel div{background:#f0f9ff;border-color:#b9e6fe}.ga4-pipeline-metrics div{border:1px solid #eef0f4;border-radius:16px;padding:12px;background:#f9fafb}.ga4-pipeline-metrics strong{display:block;color:#101828;font-size:24px}.ga4-pipeline-metrics span{display:block;color:#344054;font-size:13px;font-weight:800}.ga4-pipeline-metrics em{display:block;margin-top:4px;color:#667085;font-size:12px;font-style:normal}.ga4-pipeline-lists{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:14px}.ga4-pipeline-lists h4{margin:0 0 8px;color:#101828;font-size:14px}.ga4-pipeline-lists p{display:flex;justify-content:space-between;gap:12px;margin:0 0 6px;color:#344054;font-size:13px}.ga4-pipeline-lists span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ga4-pipeline-lists b{color:#101828}.ga4-pipeline-note{padding:14px;border-radius:16px;background:#fff7ed;color:#9a3412!important;font-weight:700}@media(max-width:900px){.ga4-pipeline-grid,.ga4-pipeline-lists{grid-template-columns:1fr}.ga4-pipeline-panel .section-heading{display:block}.ga4-pipeline-metrics{grid-template-columns:1fr 1fr}}@media(max-width:560px){.ga4-pipeline-metrics{grid-template-columns:1fr}.ga4-pipeline-card{padding:14px;border-radius:18px}.ga4-pipeline-panel h3{font-size:24px}}
  `}</style>
 </section>;
}
