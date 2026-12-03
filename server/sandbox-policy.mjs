export function sandboxContainer({name,image,runtime='docker',candidate=false,document=false,language='node',labels=[]},program){
  const args=['run','--rm','-i','--pull=never','--name',name,
    ...labels.flatMap(label=>['--label',label]),
    '--network=none','--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size=96m',
    '--user','1000:1000','--cap-drop=ALL','--security-opt=no-new-privileges',
    '--pids-limit',candidate?'160':'48','--memory',candidate?'900m':document?'384m':'192m','--cpus','1'];
  if(runtime==='runsc')args.push('--runtime','runsc');
  const command=language==='python'?['python3','-I','-B','-c',program]:['node','--input-type=module','-e',program];
  return [...args,image,...command];
}
