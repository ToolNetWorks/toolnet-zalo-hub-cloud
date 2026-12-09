const routes=[
  ['GET',/^\/v1\/health$/],['GET',/^\/v1\/accounts$/],
  ['GET',/^\/v1\/accounts\/[a-zA-Z0-9_-]+\/(status|events)$/],
  ['POST',/^\/v1\/accounts\/[a-zA-Z0-9_-]+\/messages\/send$/],
  ['POST',/^\/v1\/admin\/login\/qr$/],['GET',/^\/v1\/admin\/login\/qr\/[a-zA-Z0-9_-]+$/],
  ['POST',/^\/v1\/admin\/accounts\/[a-zA-Z0-9_-]+\/(pause|resume)$/],['DELETE',/^\/v1\/admin\/accounts\/[a-zA-Z0-9_-]+$/],
  ['GET',/^\/v1\/admin\/api-keys$/],['POST',/^\/v1\/admin\/api-keys$/],['DELETE',/^\/v1\/admin\/api-keys\/[a-zA-Z0-9_-]+$/]
];
const fail=(status,error)=>Response.json({success:false,error},{status,headers:{'Cache-Control':'no-store'}});
export default {async fetch(request,env){
  const url=new URL(request.url);
  if(!routes.some(([m,re])=>m===request.method&&re.test(url.pathname)))return fail(404,'ENDPOINT_NOT_FOUND');
  if(!env.ZALO_ENGINE_URL||!env.INTERNAL_API_KEY||env.INTERNAL_API_KEY.length<32)return fail(503,'GATEWAY_NOT_CONFIGURED');
  let origin;try{origin=new URL(env.ZALO_ENGINE_URL)}catch{return fail(503,'INVALID_ENGINE_URL')}
  if(origin.protocol!=='https:'||origin.username||origin.password||!origin.hostname.endsWith('.onrender.com'))return fail(503,'INVALID_ENGINE_URL');
  const headers=new Headers({'X-Internal-API-Key':env.INTERNAL_API_KEY,'Accept':'application/json'});
  const auth=request.headers.get('Authorization');
  if(url.pathname!=='/v1/health'&&(!auth||!auth.startsWith('Bearer ')))return fail(401,'MISSING_API_KEY');
  if(auth)headers.set('Authorization',auth);
  const isPost=request.method==='POST';
  let body;
  if(isPost){
    const reader=request.body?.getReader();const chunks=[];let size=0;
    if(reader){while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>65536){await reader.cancel();return fail(413,'PAYLOAD_TOO_LARGE')}chunks.push(value)}}
    const data=new Uint8Array(size);let offset=0;for(const chunk of chunks){data.set(chunk,offset);offset+=chunk.length}
    if(size){body=data;headers.set('Content-Type','application/json')}
  }
  try{
    const upstream=await fetch(new URL(url.pathname,origin.origin),{method:request.method,headers,body,redirect:'manual',signal:AbortSignal.timeout(25000)});
    if(upstream.status>=300&&upstream.status<400)return fail(502,'ENGINE_REDIRECT');
    if(!(upstream.headers.get('content-type')||'').includes('application/json'))return fail(502,'ENGINE_UNAVAILABLE');
    return new Response(upstream.body,{status:upstream.status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
  }catch{return fail(502,'ENGINE_UNAVAILABLE')}
}};
