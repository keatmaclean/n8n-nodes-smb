import type { ICredentialType, INodeProperties } from 'n8n-workflow';

export class SmbApi implements ICredentialType {
	name = 'smbApi';

	displayName = 'SMB';

	documentationUrl = 'https://www.samba.org/samba/docs/current/man-html/smbclient.1.html';

	properties: INodeProperties[] = [
		{
			displayName: 'Host',
			name: 'host',
			type: 'string',
			default: '',
			required: true,
			placeholder: 'fileserver.example.com',
			description: 'Hostname or IP address of the SMB server',
		},
		{
			displayName: 'Share',
			name: 'share',
			type: 'string',
			default: '',
			required: true,
			placeholder: 'private',
			description: 'Name of the share to connect to (without leading slashes)',
		},
		{
			displayName: 'Username',
			name: 'username',
			type: 'string',
			default: '',
			required: true,
		},
		{
			displayName: 'Password',
			name: 'password',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			description: 'Leave empty only for guest or anonymous shares',
		},
		{
			displayName: 'Domain / Workgroup',
			name: 'domain',
			type: 'string',
			default: '',
			placeholder: 'CORP',
		},
		{
			displayName: 'Base Path',
			name: 'basePath',
			type: 'string',
			default: '',
			placeholder: 'n8n/exports',
			description:
				'Optional folder inside the share. Every operation is confined to it, so workflows cannot reach anything above this folder',
		},
		{
			displayName: 'Port',
			name: 'port',
			type: 'number',
			default: 445,
		},
		{
			displayName: 'Minimum SMB Protocol',
			name: 'minProtocol',
			type: 'options',
			options: [
				{ name: 'SMB 2.0 or Newer', value: 'SMB2' },
				{ name: 'SMB 3.0 or Newer', value: 'SMB3' },
				{ name: 'SMB 3.1.1 Only', value: 'SMB3_11' },
			],
			default: 'SMB2',
			description: 'SMB1 is intentionally not offered',
		},
		{
			displayName: 'Require Encryption',
			name: 'requireEncryption',
			type: 'boolean',
			default: false,
			description:
				'Whether to require SMB3 encryption for the whole session. The connection fails if the server does not support it',
		},
		{
			displayName: 'Command Timeout (Seconds)',
			name: 'timeout',
			type: 'number',
			default: 120,
			typeOptions: { minValue: 5 },
			description: 'Maximum time for a single smbclient call. Raise this for very large transfers',
		},
		{
			displayName: 'Parallel Sessions',
			name: 'parallelSessions',
			type: 'number',
			default: 1,
			typeOptions: { minValue: 1, maxValue: 8 },
			description:
				'How many smbclient connections List may open at once when it runs over many input items. 1 is the safest. Higher values are faster over slow links but put more simultaneous logins on the file server (maximum 8)',
		},
	];
}
