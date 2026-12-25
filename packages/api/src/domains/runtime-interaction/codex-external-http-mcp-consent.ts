import type { AdmittedExternalHttpServer } from '../../config/codex-external-http-mcp-admission.js';
import { requireStoredNativeConsent } from './stored-native-consent.js';

export function requireExternalHttpMcpConsent(
  input: Omit<Parameters<typeof requireStoredNativeConsent>[0], 'directory' | 'prompt' | 'signedUpdate'> & {
    servers: readonly AdmittedExternalHttpServer[];
  },
) {
  const { servers, ...rest } = input;
  const serverLines = [...servers]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name, url }) => `- ${name}: ${url}`);

  return requireStoredNativeConsent({
    ...rest,
    signedUpdate: undefined,
    directory: 'codex-v2-external-http-mcp-consents',
    prompt: {
      provider: {
        providerId: 'openai',
        method: 'external_http_mcp/direct',
        requestId: input.fingerprint,
        threadId: input.owner.threadId,
      },
      title: '允许 Codex 直连已配置的外部 HTTPS MCP？',
      description: [
        '此角色在猫咖配置与本机 Codex 原生配置中均启用了以下外部 HTTPS MCP 服务：',
        ...serverLines,
        '直连仅绑定当前属主、角色、项目和此物理工作目录，绝不向外部地址发送猫咖回调凭据（x-callback-token）。',
        '修改任何服务名称或 URL 都会使本次批准失效并重新确认。',
        `批准指纹 ${input.fingerprint}。`,
      ].join('\n'),
      decisions: [
        { id: 'retain', label: '允许外部直连', outcome: 'accept' },
        { id: 'decline', label: '拒绝直连', outcome: 'decline' },
      ],
    },
  });
}
