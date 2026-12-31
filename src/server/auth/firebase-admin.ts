import 'server-only';
import {applicationDefault,getApps,initializeApp} from 'firebase-admin/app';
import {getAuth} from 'firebase-admin/auth';
import {authenticateVerifiedToken,extractBearer,type AuthenticationResult} from './principal';

const APP_NAME='nashtarek-auth';

// No Firebase app or network connection is constructed on module import.
export async function authenticateFirebaseBearer(header:string|null):Promise<AuthenticationResult>{
  if(!extractBearer(header))return {ok:false,reason:header?'AUTH_REJECTED':'AUTH_REQUIRED'};
  const projectId=process.env.FIREBASE_PROJECT_ID?.trim();
  // Emulator accepts unsigned credentials. Never enable it via an accidental env variable.
  if(!projectId||process.env.FIREBASE_AUTH_EMULATOR_HOST)return {ok:false,reason:'AUTH_UNAVAILABLE'};
  try {
    const existing=getApps().find(app=>app.name===APP_NAME);
    if(existing&&existing.options.projectId!==projectId)return {ok:false,reason:'AUTH_UNAVAILABLE'};
    const app=existing??initializeApp({projectId,credential:applicationDefault()},APP_NAME);
    const auth=getAuth(app);
    // checkRevoked=true also checks the user's revoked/disabled status.
    return await authenticateVerifiedToken(header,projectId,token=>auth.verifyIdToken(token,true));
  }catch{
    // Do not surface credentials, tokens, SDK error messages or personal information.
    return {ok:false,reason:'AUTH_UNAVAILABLE'};
  }
}
