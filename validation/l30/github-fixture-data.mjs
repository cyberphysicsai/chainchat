export const repository = 'fixture-owner/preview-rpc';
export const privateRepository = 'fixture-owner/private-preview-rpc';

export const fixtureIdentities = {
  research: { profileId: `ghp_${'a'.repeat(32)}`, accountId: 8101, token: 'fixture-preview-github-research' },
  system: { profileId: `ghp_${'b'.repeat(32)}`, accountId: 8102, token: 'fixture-preview-github-system' },
  denied: { profileId: `ghp_${'c'.repeat(32)}`, accountId: 8103, token: 'fixture-preview-github-denied' },
  personal: { profileId: `ghp_${'d'.repeat(32)}`, accountId: 8104, token: 'fixture-preview-github-unselected-personal' },
  service: { token: 'fixture-preview-github-service' },
  ambient: { token: 'fixture-preview-github-ambient' },
};

export const issueNumber = 8121;
export const privateIssueNumber = 8199;
