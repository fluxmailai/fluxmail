import { googleAuthLibrary } from 'googleapis-common';

// googleapis-common pins google-auth-library to an exact version. Re-export that
// copy so callers create OAuth clients the Gmail API accepts without installing
// a second copy whose version has to be kept in sync.
export { OAuth2Client } from 'googleapis-common';
// oxlint-disable-next-line no-redeclare -- The value and the type share a name, as the enum they re-export does.
export const CodeChallengeMethod = googleAuthLibrary.CodeChallengeMethod;
export type CodeChallengeMethod = googleAuthLibrary.CodeChallengeMethod;
export type Credentials = googleAuthLibrary.Credentials;
