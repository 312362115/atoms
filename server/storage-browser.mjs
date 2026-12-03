export async function browserStorageRequest(base,scope,value,{headers={},offerDownload,request=fetch}={}){
  const {action,bucket,key,file,target,entryId}=value??{};
  if(typeof bucket!=='string'||bucket.length>63||typeof key!=='string'||key.length>600)throw new Error('文件路径无效');
  const directory=base+'/buckets/'+encodeURIComponent(bucket);
  const params=query=>new URLSearchParams({...scope,...query}).toString();
  const object=directory+'/object?'+params({key});
  const transfer={signal:AbortSignal.timeout(110000)};
  let response;
  if(action==='list'){
    response=await request(directory+'?'+params({folder:key}),{headers});
  }else if(action==='mkdir'){
    response=await request(directory+'/folders?'+params({}),{method:'POST',headers:{...headers,'Content-Type':'application/json'},
      body:JSON.stringify({key})});
  }else if(action==='put'){
    if(!(file instanceof Blob))throw new Error('请选择文件');
    if(file.size>100*1024*1024)throw new Error('文件超过 100 MiB');
    response=await request(object,{...transfer,method:'PUT',headers:{...headers,'Content-Type':'application/octet-stream'},body:file});
  }else if(action==='get'){
    response=await request(object,{...transfer,headers});
  }else if(action==='download'){
    offerDownload({href:object,name:key.slice(key.lastIndexOf('/')+1),bucket,key});
    return {ready:true};
  }else if(action==='rename'){
    if(typeof target!=='string')throw new Error('请输入新文件名');
    response=await request(object,{method:'PATCH',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({key:target,entryId})});
  }else if(action==='remove'){
    const query={key,...(typeof entryId==='string'?{entryId}:{})};
    response=await request(directory+'/object?'+params(query),{method:'DELETE',headers});
  }else throw new Error('文件操作无效');

  if(!response.ok){
    const error=await response.json().catch(()=>({}));
    throw Object.assign(new Error(error.message??'文件传输失败'),{status:response.status,code:error.code});
  }
  if(action==='get'){
    const payload=await response.blob();
    return payload.slice(0,payload.size,response.headers.get('X-Atoms-File-Media')??'application/octet-stream');
  }
  return response.status===204?{}:response.json();
}
