import type { Route } from "./router.js";

type Json = Record<string, unknown>;

/** "*string, what it is" → a schema and whether it is required. */
function field(spec: string): { schema: Json; required: boolean; description?: string } {
  const required = spec.startsWith("*");
  // "type, description" or "type (description)": the type is the first word.
  const m = /^\s*([A-Za-z]*(?:\[\])?)\s*,?\s*(.*)$/s.exec(required ? spec.slice(1) : spec)!;
  const t = m[1] || "string";
  const description = m[2]!.replace(/^\((.*)\)$/s, "$1").trim() || undefined;
  const schema: Json =
    t.endsWith("[]") ? { type: "array", items: { type: t.slice(0, -2) || "string" } } : ["string", "integer", "number", "boolean", "object"].includes(t) ? { type: t } : { type: "string" };
  return { schema, required, ...(description ? { description } : {}) };
}

const SECURITY: Record<Route["access"], Json[]> = {
  public: [],
  operator: [{ operatorToken: [] }],
  read: [{ apiKey: [] }, { operatorToken: [] }],
  write: [{ apiKey: [] }, { operatorToken: [] }],
  admin: [{ apiKey: [] }, { operatorToken: [] }],
};

const ACCESS_NOTE: Record<Route["access"], string> = {
  public: "No key: the request carries its own proof.",
  operator: "Operator only (KG_ADMIN_TOKEN, or no token from this machine on a local loopback server).",
  read: "A project key with read scope, or the operator naming the project.",
  write: "A project key with write scope, or the operator naming the project.",
  admin: "A project key with admin scope, or the operator naming the project.",
};

/** OpenAPI 3.1 for every route the server answers, built from the same table the server dispatches on. */
export function openApiDocument(routes: Route[], version = "0.1.0"): Json {
  const paths: Record<string, Record<string, Json>> = {};
  for (const r of routes) {
    const path = r.path.replace(/:(\w+)/g, "{$1}");
    const parameters: Json[] = r.keys.map((k) => ({ name: k, in: "path", required: true, schema: { type: "string" } }));
    for (const [name, spec] of Object.entries(r.doc.query ?? {})) {
      const f = field(spec);
      parameters.push({ name, in: "query", required: f.required, schema: f.schema, ...(f.description ? { description: f.description } : {}) });
    }
    if (["read", "write", "admin"].includes(r.access)) {
      parameters.push({ name: "x-kg-project", in: "header", required: false, schema: { type: "string" }, description: "The project, when the operator token is used instead of a project key (or ?project=)." });
    }
    const op: Json = {
      operationId: `${r.method.toLowerCase()}${path.replace(/[^\w]+(\w)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ""))}`,
      summary: r.doc.summary,
      description: [r.doc.description, ACCESS_NOTE[r.access]].filter(Boolean).join("\n\n"),
      tags: [r.doc.tag],
      security: SECURITY[r.access],
      ...(parameters.length ? { parameters } : {}),
      responses: {
        "200": r.doc.produces ? { description: "OK", content: { [r.doc.produces]: { schema: { type: "string", format: "binary" } } } } : { description: "OK", content: { "application/json": { schema: {} } } },
        ...(r.access === "public" ? {} : { "401": { description: "No key, a wrong key, or too little scope" } }),
        "400": { description: "Bad input" },
        "404": { description: "Not found, or not visible to this caller" },
      },
    };
    if (r.doc.body) {
      const properties: Json = {};
      const required: string[] = [];
      for (const [name, spec] of Object.entries(r.doc.body)) {
        const f = field(spec);
        properties[name] = { ...f.schema, ...(f.description ? { description: f.description } : {}) };
        if (f.required) required.push(name);
      }
      op.requestBody = { required: required.length > 0, content: { "application/json": { schema: { type: "object", properties, ...(required.length ? { required } : {}) } } } };
    } else if (r.doc.upload) {
      op.requestBody = { required: true, content: { [r.doc.upload]: { schema: { type: "string", format: "binary" } } } };
    }
    (paths[path] ??= {})[r.method.toLowerCase()] = op;
  }
  const tags = [...new Set(routes.map((r) => r.doc.tag))].map((name) => ({ name }));
  return {
    openapi: "3.1.0",
    info: {
      title: "Knowledge layer API",
      version,
      description: "Project routes take a project key (Authorization: Bearer <key>, or x-api-key). The operator token (KG_ADMIN_TOKEN) manages organizations and projects, and can call project routes by naming the project with x-kg-project. Secrets are never returned.",
    },
    tags,
    paths,
    components: {
      securitySchemes: {
        apiKey: { type: "http", scheme: "bearer", description: "A project key from kg key create or the admin routes." },
        operatorToken: { type: "http", scheme: "bearer", description: "KG_ADMIN_TOKEN, set where kg serve runs." },
      },
    },
  };
}

/**
 * A plain page that lists the routes from the OpenAPI document and can send a request with a key.
 * Everything inside is built with textContent; nothing from a response is ever run as markup.
 */
export const DOCS_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>API</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;color:#1a1a1a;background:#fafafa}
header{padding:12px 20px;border-bottom:1px solid #ddd;background:#fff;display:flex;gap:12px;align-items:center;flex-wrap:wrap}
header h1{font-size:16px;margin:0 12px 0 0}
input,select,textarea,button{font:inherit;font-size:13px}
input,textarea{border:1px solid #ccc;border-radius:4px;padding:4px 6px}
button{border:1px solid #888;border-radius:4px;background:#fff;padding:4px 10px;cursor:pointer}
main{padding:12px 20px;max-width:1100px}
h2{font-size:14px;margin:20px 0 6px;color:#555;text-transform:uppercase;letter-spacing:.04em}
details{background:#fff;border:1px solid #e2e2e2;border-radius:4px;margin:4px 0}
summary{padding:6px 10px;cursor:pointer;font-size:13px}
.m{display:inline-block;width:56px;font-weight:600;font-family:ui-monospace,monospace}
.p{font-family:ui-monospace,monospace}
.s{color:#666;margin-left:8px}
.body{padding:8px 12px;border-top:1px solid #eee;font-size:13px}
.body p{margin:4px 0;white-space:pre-wrap}
label{display:block;margin:4px 0}
label span{display:inline-block;min-width:120px;font-family:ui-monospace,monospace}
pre{background:#f3f3f3;padding:8px;overflow:auto;max-height:360px;font-size:12px}
textarea{width:100%;min-height:80px;font-family:ui-monospace,monospace}
</style></head><body>
<header><h1>API</h1>
<label>Key <input id="key" type="password" size="40" placeholder="project key or operator token" autocomplete="off"></label>
<label>Project <input id="project" size="24" placeholder="prj_... (with the operator token)"></label>
<a id="spec" href="openapi.json">openapi.json</a></header>
<main id="main">Loading…</main>
<script>
(function(){
  var main=document.getElementById('main');
  function el(t,a,txt){var e=document.createElement(t);if(a)for(var k in a)e.setAttribute(k,a[k]);if(txt!=null)e.textContent=txt;return e;}
  fetch('openapi.json').then(function(r){return r.json();}).then(function(doc){
    main.textContent='';
    var byTag={};
    Object.keys(doc.paths).forEach(function(path){Object.keys(doc.paths[path]).forEach(function(m){var op=doc.paths[path][m];(byTag[op.tags[0]]=byTag[op.tags[0]]||[]).push({path:path,method:m,op:op});});});
    Object.keys(byTag).forEach(function(tag){
      main.appendChild(el('h2',null,tag));
      byTag[tag].forEach(function(x){main.appendChild(operation(x));});
    });
  }).catch(function(e){main.textContent='Could not load openapi.json: '+e;});
  function operation(x){
    var d=el('details'),s=el('summary');
    s.appendChild(el('span',{class:'m'},x.method.toUpperCase()));s.appendChild(el('span',{class:'p'},x.path));s.appendChild(el('span',{class:'s'},x.op.summary));
    d.appendChild(s);
    var b=el('div',{class:'body'});d.appendChild(b);
    if(x.op.description)b.appendChild(el('p',null,x.op.description));
    var inputs=[];
    (x.op.parameters||[]).forEach(function(p){
      if(p.in==='header')return;
      var l=el('label'),i=el('input',{size:'40'});l.appendChild(el('span',null,p.name+(p.required?' *':'')));l.appendChild(i);
      if(p.description)l.appendChild(el('span',{class:'s'},p.description));
      b.appendChild(l);inputs.push({p:p,i:i});
    });
    var body=null,file=null,rb=x.op.requestBody&&x.op.requestBody.content;
    if(rb&&rb['application/json']){
      var props=(rb['application/json'].schema||{}).properties||{},sample={};
      Object.keys(props).forEach(function(k){sample[k]=props[k].type==='array'?[]:props[k].type==='boolean'?false:props[k].type==='object'?{}:props[k].type==='integer'||props[k].type==='number'?0:'';});
      body=el('textarea');body.value=JSON.stringify(sample,null,2);b.appendChild(body);
    }else if(rb){file=el('input',{type:'file'});b.appendChild(file);}
    var go=el('button',null,'Send'),out=el('pre');out.hidden=true;b.appendChild(go);b.appendChild(out);
    go.onclick=function(){
      var path=x.path,q=new URLSearchParams();
      for(var j=0;j<inputs.length;j++){var v=inputs[j].i.value;if(!v)continue;if(inputs[j].p.in==='path')path=path.replace('{'+inputs[j].p.name+'}',encodeURIComponent(v));else q.set(inputs[j].p.name,v);}
      var h={},key=document.getElementById('key').value.trim(),proj=document.getElementById('project').value.trim();
      if(key)h['authorization']='Bearer '+key;if(proj)h['x-kg-project']=proj;
      var init={method:x.method.toUpperCase(),headers:h};
      if(body){h['content-type']='application/json';init.body=body.value;}
      if(file&&file.files[0])init.body=file.files[0];
      var qs=q.toString();
      out.hidden=false;out.textContent='…';
      fetch(path+(qs?'?'+qs:''),init).then(function(r){
        var ct=r.headers.get('content-type')||'';
        if(ct.indexOf('json')<0)return r.blob().then(function(bl){out.textContent=r.status+' '+ct+' ('+bl.size+' bytes)';});
        return r.text().then(function(t){var shown=t;try{shown=JSON.stringify(JSON.parse(t),null,2);}catch(e){}out.textContent=r.status+'\\n'+shown;});
      }).catch(function(e){out.textContent=String(e);});
    };
    return d;
  }
})();
</script></body></html>
`;
