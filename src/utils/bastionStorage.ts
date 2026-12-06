import { BastionExpectStep, JumpServerConfig } from '../types';
import { decryptSecret, encryptSecret } from './sessionStorage';

const STORAGE_KEY_JUMPSERVERS = 'aiterminal_bastion_jumpservers';

export function getSavedJumpServers(): JumpServerConfig[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_JUMPSERVERS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((rawItem: unknown) => {
      const item = (rawItem && typeof rawItem === 'object' ? rawItem : {}) as Record<string, unknown>;
      return {
        id: String(item.id || `jms-${Date.now()}`),
        name: String(item.name || 'JumpServer'),
        baseUrl: String(item.baseUrl || ''),
        token: typeof item.token === 'string' && item.token ? decryptSecret(item.token) : '',
        orgId: typeof item.orgId === 'string' ? item.orgId : '',
        sshGatewayHost: typeof item.sshGatewayHost === 'string' ? item.sshGatewayHost : '',
        sshGatewayPort: typeof item.sshGatewayPort === 'number' ? item.sshGatewayPort : 2222,
        insecureTls: Boolean(item.insecureTls),
      };
    });
  } catch {
    return [];
  }
}

export function saveJumpServers(configs: JumpServerConfig[]): void {
  try {
    const secured = configs.map((c) => ({
      ...c,
      token: c.token ? encryptSecret(c.token) : '',
    }));
    localStorage.setItem(STORAGE_KEY_JUMPSERVERS, JSON.stringify(secured));
    window.dispatchEvent(new CustomEvent('aiterminal_bastion_updated'));
  } catch (err) {
    console.error('Failed saving JumpServer configs:', err);
  }
}

export interface CloudBastionPreset {
  id: string;
  name: string;
  nameZh: string;
  description: string;
  descriptionZh: string;
  proxyCommandTemplate: string;
  exampleHost: string;
  defaultPort: number;
  defaultUser: string;
}

export const CLOUD_BASTION_PRESETS: CloudBastionPreset[] = [
  {
    id: 'aws-ssm',
    name: 'AWS Systems Manager (SSM)',
    nameZh: 'AWS SSM 无公网会话通道',
    description: 'Tunnel SSH over AWS SSM Session Manager without opening port 22.',
    descriptionZh: '无需开放 22 端口，通过 AWS CLI SSM 插件安全穿透直连 EC2 实例。',
    proxyCommandTemplate:
      'aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p',
    exampleHost: 'i-0123456789abcdef0',
    defaultPort: 22,
    defaultUser: 'ec2-user',
  },
  {
    id: 'teleport',
    name: 'Teleport Proxy (tsh)',
    nameZh: 'Teleport 零信任堡垒机 (tsh)',
    description: 'Connect through Teleport zero-trust proxy using local `tsh` CLI.',
    descriptionZh: '通过本地 Teleport `tsh` 代理隧道安全接入零信任内网节点。',
    proxyCommandTemplate: 'tsh proxy ssh --cluster=prod --proxy=teleport.example.com:443 %r@%h:%p',
    exampleHost: 'prod-node-01',
    defaultPort: 3022,
    defaultUser: 'root',
  },
  {
    id: 'cloudflare-access',
    name: 'Cloudflare Access (cloudflared)',
    nameZh: 'Cloudflare Access 零信任隧道',
    description: 'Route SSH through Cloudflare Tunnel zero-trust gateway.',
    descriptionZh: '经由 Cloudflare Tunnel 零信任网关转发 SSH 流量。',
    proxyCommandTemplate: 'cloudflared access ssh --hostname %h',
    exampleHost: 'ssh.internal.example.com',
    defaultPort: 22,
    defaultUser: 'root',
  },
  {
    id: 'aliyun-bastion',
    name: 'Alibaba Cloud Bastion (SSH Direct)',
    nameZh: '阿里云堡垒机运维直连格式',
    description: 'Connect using Alibaba Cloud Bastion direct account format `<bastion_user>@<asset_user>@<asset_ip>`.',
    descriptionZh: '使用阿里云堡垒机直连账号格式（`堡垒机账号@资产账号@资产IP`）经 60022 端口直达目标机。',
    proxyCommandTemplate: '',
    exampleHost: 'bastion-cn-hangzhou.aliyuncs.com',
    defaultPort: 60022,
    defaultUser: 'ops_user@root@10.0.1.10',
  },
  {
    id: 'tencent-bastion',
    name: 'Tencent Cloud Bastion (SSH Direct)',
    nameZh: '腾讯云堡垒机运维直连格式',
    description: 'Connect using Tencent Cloud Bastion direct format on port 22.',
    descriptionZh: '使用腾讯云堡垒机直连格式（`堡垒机账号#资产账号#资产IP`）直达目标主机。',
    proxyCommandTemplate: '',
    exampleHost: 'bastion.tencentcloud.example.com',
    defaultPort: 22,
    defaultUser: 'ops_user#root#10.0.1.10',
  },
];

export const DEFAULT_MENU_EXPECT_PRESET: BastionExpectStep[] = [
  {
    id: 'step-host',
    expectPattern: 'Opt>|Please input|选择主机|输入IP',
    sendText: '{target_host}',
    isSecret: false,
    useTotp: false,
    delayMs: 300,
  },
  {
    id: 'step-account',
    expectPattern: '\\[ID\\]|Select account|选择账号',
    sendText: '1',
    isSecret: false,
    useTotp: false,
    delayMs: 250,
  },
];
