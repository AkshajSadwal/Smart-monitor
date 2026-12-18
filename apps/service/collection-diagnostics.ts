import {appendFileSync,existsSync,statSync,writeFileSync} from 'node:fs';
import {z} from 'zod';
import {ApiError} from './api';

export const browserHandoffReason=z.enum([
  'browser-auth-missing','browser-auth-ambiguous','browser-auth-changed','browser-csrf-missing','browser-csrf-ambiguous',
]);
export const workerFailureReason=z.enum([
  'worker-unavailable','worker-timeout','worker-output-limit','worker-busy','worker-credentials-invalid','worker-account-inactive','worker-profile-unavailable','worker-request-failed','worker-response-invalid',
  'upstream-auth-rejected','upstream-logged-out-page','upstream-restricted','upstream-verification','upstream-network-failure','upstream-response-invalid','upstream-error',
  'request-limited','capacity-exhausted','upstream-rate-limited',
]);
export const collectionReason=z.enum([
  ...browserHandoffReason.options,...workerFailureReason.options,
  'browser-disconnected','browser-unconfirmed','browser-expired','browser-verification','browser-restricted','browser-rate-limited',
  'desktop-unavailable','vault-unavailable','grant-missing','grant-invalid','grant-binding-changed','grant-binding-renewed','grant-deadline','profile-mismatch',
  'collection-request-failed','collection-timeout',
]);
export type CollectionReason=z.infer<typeof collectionReason>;
export type CollectionOperation='connect'|'search'|'lookup'|'following'|'grant';
export const collectionReasonHeader='x-monitor-collection-reason';

export class CollectionFailure extends ApiError {
  constructor(status:number,readonly reason:CollectionReason,message:string,readonly retryAt?:number){
    super(status,'X_SESSION_UNAVAILABLE',message);
  }
}

export type CollectionDiagnostics=(operation:CollectionOperation,reason:CollectionReason,status:number)=>void;

export function writeCollectionDiagnostic(file:string,slot:number,operation:CollectionOperation,reason:CollectionReason,status:number){
  try {
    const line=JSON.stringify({at:new Date().toISOString(),slot,operation,reason,status})+'\n';
    const options={encoding:'utf8',mode:0o600} as const;
    if(existsSync(file)&&statSync(file).size>=256*1024)writeFileSync(file,line,options);
    else appendFileSync(file,line,options);
  } catch {
    // A log write must not interfere with account state or monitoring.
  }
}
