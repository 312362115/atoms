import { digest } from './db.mjs';

// A flight only exists while the authorized read is in progress.
export function readFlights() {
  const pending = new Map();
  return function join(scope, execute) {
    const key = digest(JSON.stringify([
      scope.session, scope.project, scope.environment, scope.version, scope.generation,
      scope.artifactHash, scope.revision, scope.rows, scope.action??null,
    ]));
    const existing = pending.get(key);
    if (existing) return { result:existing, coalesced:true };

    const result = Promise.resolve().then(execute).finally(()=>pending.delete(key));
    pending.set(key,result);
    return { result, coalesced:false };
  };
}
