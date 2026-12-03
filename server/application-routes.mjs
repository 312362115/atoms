import {Problem} from './problem.mjs';
import {applicationRows} from './application-data.mjs';
import {routeValue} from './workspace-contract.mjs';

export function matchApplicationRoute(routes,request,input){
  if(!request||typeof request.method!=='string'||typeof request.path!=='string'){
    throw new Problem(422,'业务路由调用缺少方法或路径','APP_ROUTE_INVALID');
  }
  const route=routes?.find(item=>item.method===request.method&&item.path===request.path);
  if(!route)throw new Problem(404,'当前版本未声明此业务路由','APP_ROUTE_NOT_FOUND');
  try{return {route,input:routeValue(route.input,input)};}
  catch(error){throw new Problem(422,error.message,'APP_ROUTE_INPUT_INVALID');}
}

export function validateApplicationResult(kind,route,result){
  try{
    if(!result||typeof result!=='object'||Array.isArray(result))throw new Error('业务路由没有返回有效结果');
    const data=routeValue(route.output,result.data);
    if(route.mode==='read'){
      if(Object.hasOwn(result,'rows'))throw new Error('读取路由不能提交记录');
      return {data};
    }
    return {data,rows:applicationRows(kind,result.rows)};
  }catch(error){throw new Problem(422,error.message,'APP_ROUTE_RESULT_INVALID');}
}
