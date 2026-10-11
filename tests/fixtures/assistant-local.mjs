// Synthetic, loopback-only text inference server for browser tests; never a real provider.
import http from "node:http";
http.createServer((request,response)=>{
  if(request.method==="GET"&&request.url==="/"){response.writeHead(200).end("synthetic");return;}
  if(request.method!=="POST"||request.url!=="/v1/chat/completions"){response.writeHead(404).end();return;}
  let body="";request.on("data",chunk=>{body+=chunk;if(body.length>100000)request.destroy();});request.on("end",()=>{
    try {
      const input=JSON.parse(body),context=JSON.parse(input.messages.at(-1).content);
      const output={reply:"合成応答：まず用紙を探せます。",next_step:"用紙を探す",reason:"合成データの確認用です。",actions:[{kind:"task.add",expected_version:null,payload:{title:context.raw_text,intended_on:context.date,deadline:{kind:"unknown"},duration_minutes:null,preparation_minutes:null,priority:0}}]};
      response.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify({choices:[{message:{content:JSON.stringify(output)},finish_reason:"stop"}]}));
    }catch{response.writeHead(400).end();}
  });
}).listen(8096,"127.0.0.1",()=>console.log("Synthetic assistant fixture ready on loopback:8096"));
