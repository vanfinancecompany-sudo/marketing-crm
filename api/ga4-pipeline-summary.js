import { loadGa4PipelineSummary } from './_ga4-data-api.js';
import { loadLiveApplicationCompletions } from './_live-application-completions.js';
import { loadCrmApplicationOpportunities } from './_crm-application-opportunities.js';
import { loadWebsiteBusinessReport } from './_website-business-report.js';
import { loadWebsiteTraffic, TRAFFIC_COUNTRY_CODE, TRAFFIC_DEFINITION_VERSION } from '../lib/websiteTraffic.js';
import { getSupabaseServiceAdmin } from './_vansco-cache-utils.js';

// Central traffic contract (lib/websiteTraffic.js). A failure here never breaks GA4 or application
// reporting: consumers receive an explicit unavailable block instead of zeros.
async function websiteTrafficBlock(periods){
 try{
  let supabase=null;
  try{supabase=getSupabaseServiceAdmin();}catch{supabase=null;}
  return await loadWebsiteTraffic({supabase,...(periods?{periods}:{})});
 }catch(error){
  console.error('[website-traffic] unavailable:',error?.message||error);
  return {ok:false,version:TRAFFIC_DEFINITION_VERSION,countryCode:TRAFFIC_COUNTRY_CODE,configured:false,message:'UK website traffic reporting is temporarily unavailable.',sites:{}};
 }
}

// Adds Vercel figures to each business-report period without changing its first-party columns.
export function withBusinessReportTraffic(report,traffic){
 if(!report?.sites)return report;
 const sites=Object.fromEntries(Object.entries(report.sites).map(([key,site])=>{
  const trafficSite=traffic?.sites?.[key];
  const periods=Object.fromEntries(Object.entries(site.periods||{}).map(([period,values])=>{
   const vercel=trafficSite?.periods?.[period];
   return [period,{...values,vercelEstimatedVisitors:vercel?.estimatedVisitors||null,vercelPageViews:vercel?.pageViews||null}];
  }));
  return [key,{...site,periods,primaryTrafficSource:trafficSite?.primarySource||'vercel',trafficCoverageStart:trafficSite?.coverageStart||null}];
 }));
 return {...report,sites,trafficVersion:traffic?.version||null,trafficConfigured:Boolean(traffic?.configured),trafficMessage:traffic?.message||''};
}

function clean(value,limit=500){return String(value||'').trim().slice(0,limit);}
function number(value){const parsed=Number(value);return Number.isFinite(parsed)?parsed:0;}

function withLiveApplicationCompletions(summary,live){
 if(!summary||!Array.isArray(summary.sites)||!live?.sites)return summary;
 return {
  ...summary,
  liveApplicationDate:live.date||'',
  sites:summary.sites.map((site)=>{
   const ga4Starts=number(site.applicationStartsToday);
   const ga4Completions=number(site.applicationCompletionsToday);
   const liveSite=live.sites?.[site.key]||null;
   const liveReaches=number(liveSite?.reaches);
   const liveStarts=number(liveSite?.starts);
   const liveExplicitStarts=number(liveSite?.explicitStarts);
   const liveCompletions=number(liveSite?.completions);
   // First-party tracking is the source for application journeys whenever it loaded,
   // including a genuine zero. GA4 is only a labelled fallback when it did not load.
   const hasLiveApplicationActivity=Boolean(liveSite);
   const integrated=live.sites?.vfcRent2Buy||null;
   const effectiveStarts=hasLiveApplicationActivity?liveStarts:ga4Starts;
   const effectiveCompletions=hasLiveApplicationActivity?liveCompletions:ga4Completions;
   const effectiveConversionRate=effectiveStarts>0&&effectiveCompletions<=effectiveStarts
    ?effectiveCompletions/effectiveStarts
    :effectiveStarts===0&&effectiveCompletions===0?0:null;
   return {
    ...site,
    ga4ApplicationStartsToday:ga4Starts,
    ga4ApplicationCompletionsToday:ga4Completions,
    liveApplicationReachesToday:liveReaches,
    liveApplicationStartsToday:liveStarts,
    liveExplicitApplicationStartsToday:liveExplicitStarts,
    liveApplicationCompletionsToday:liveCompletions,
    ...(liveSite&&'eligibleStarts' in liveSite?{liveEligibleApplicationStartsToday:number(liveSite.eligibleStarts),liveIneligibleChecksToday:number(liveSite.ineligibleChecks)}:{}),
    ...(site.key==='vanFinance'&&integrated?{liveIntegratedRent2BuyToday:{reaches:number(integrated.reaches),starts:number(integrated.starts),eligibleStarts:number(integrated.eligibleStarts),ineligibleChecks:number(integrated.ineligibleChecks),completions:number(integrated.completions)}}:{}),
    applicationStartsToday:effectiveStarts,
    applicationCompletionsToday:effectiveCompletions,
    applicationStartSource:hasLiveApplicationActivity?'first_party_live':'ga4',
    applicationCompletionSource:hasLiveApplicationActivity?'first_party_live':'ga4',
    effectiveConversionRate:hasLiveApplicationActivity?effectiveConversionRate:site.conversionRate,
   };
  }),
 };
}

export function withCrmApplicationOpportunities(summary, applicationStats) {
 if (!summary || !Array.isArray(summary.sites)) return summary;
 const statsAvailable = Boolean(applicationStats?.periods?.today);
 const today = applicationStats?.periods?.today?.sites || {};
 const seven = applicationStats?.periods?.sevenDays?.sites || {};
 const twentyEight = applicationStats?.periods?.twentyEightDays?.sites || {};
 return {
  ...summary,
  applicationOpportunities: applicationStats || null,
  applicationStatsStatus: statsAvailable ? 'crm_verified' : 'unavailable',
  sites: summary.sites.map((site) => {
   const key = site.key;
   return {
    ...site,
    crmConfirmedApplicationsToday: statsAvailable ? (today[key] ?? 0) : null,
    crmConfirmedApplications7Days: statsAvailable ? (seven[key] ?? 0) : null,
    crmConfirmedApplications28Days: statsAvailable ? (twentyEight[key] ?? 0) : null,
    crmApplicationsStatus: statsAvailable ? 'verified' : 'unavailable',
    // Do not infer a conversion percentage from completion events posing as starts.
    actualApplicationConversionRate: null,
   };
  }),
 };
}

export default async function handler(request,response){
 if(request.method!=='GET')return response.status(405).json({ok:false,message:'Method not allowed.'});
 response.setHeader('Cache-Control','no-store');
 if (request.query?.traffic === '1') {
  return response.status(200).json({ok:true,websiteTraffic:await websiteTrafficBlock()});
 }
 if (request.query?.businessReport === '1') {
  try {
   const [report,traffic]=await Promise.all([loadWebsiteBusinessReport(),websiteTrafficBlock(['today','sevenDays','previousSevenDays','twentyEightDays','previousTwentyEightDays'])]);
   return response.status(200).json({ok:true,businessReport:withBusinessReportTraffic(report,traffic)});
  }
  catch { return response.status(503).json({ok:false,message:'Business reporting temporarily unavailable.'}); }
 }
 try{
  const [summary,live,confirmed,traffic]=await Promise.all([
   loadGa4PipelineSummary(),
   loadLiveApplicationCompletions().catch(()=>null),
   loadCrmApplicationOpportunities().catch((error)=> {
    console.error('[application-statistics] CRM verified counts unavailable:', error?.message || error);
    return null;
   }),
   websiteTrafficBlock(['today','yesterday','sevenDays']),
  ]);
  return response.status(200).json({...withCrmApplicationOpportunities(withLiveApplicationCompletions(summary,live),confirmed),websiteTraffic:traffic});
 }catch(error){
  return response.status(error.status||500).json({ok:false,source:'ga4',message:clean(error?.message||'GA4 pipeline summary failed.')});
 }
}

export { withLiveApplicationCompletions };
