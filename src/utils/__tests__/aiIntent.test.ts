import { describe, expect, it } from 'vitest';
import { isAiIntent } from '../aiIntent';

describe('isAiIntent (Scheme 1 structured NL/CLI router)', () => {
  it('catches English prose, conceptual topics, and unquoted CJK after known DevOps binaries', () => {
    const expectedAi = [
      'git commit the changes',
      'tail the error logs',
      'kubectl get the pods',
      'git hooks',
      'git reflogs',
      'kubectl statefulsets',
      'helm values',
      'terraform modules',
      'cargo features',
      'go channels',
      'python comprehensions',
      'node streams',
      'bash traps',
      'nginx reload',
      'ps memory usage',
      'tar compress folder',
      'curl timeout error',
      'ssh tunnel',
      'ssh connection timed out',
      'docker container keeps restarting',
      'mysql status?',
      'kubectl 查看崩溃的 pod 日志',
      'clear arp cache on both switches',
      'ip phones cannot register',
      "what's the difference between -p and -P in ssh",
      'fn main() { println!("hi"); }',
      'ModuleNotFoundError: No module named \'yaml\'',
      'Clear the screen:',
      'Ping a host by ARP request packets:',
      'hello',
    ];
    for (const q of expectedAi) {
      expect(isAiIntent(q, 'ssh', false), `Expected AI for: ${q}`).toBe(true);
    }
  });

  it('keeps real Linux, Windows PowerShell, CJK-argument CLI, and 1-edit typos in CLI lane', () => {
    const expectedCli = [
      'ls -la',
      'git status',
      'git reflog',
      'git commit -m "修复登录接口超时"',
      'kubectl get pods -A',
      'docker compose up -d',
      'nginx -s reload',
      'ps aux',
      'tar -xzvf app.tar.gz -C /opt',
      'curl http://127.0.0.1:8080/health',
      'ssh prod-web-01',
      'cp 配置文件.yml /tmp/bak/',
      'mkdir 备份目录',
      'grep "错误" /var/log/messages',
      'cmp a b',
      'bazel info',
      'Get-Process',
      'Get-Service sshd',
      'Restart-Service Spooler',
      'Test-NetConnection 10.0.0.1 -Port 22',
      'ipconfig /?',
      'del /?',
      'choice /?',
      'gti status',
      'dockre ps',
    ];
    for (const cmd of expectedCli) {
      expect(isAiIntent(cmd, 'ssh', false), `Expected CLI for: ${cmd}`).toBe(false);
    }
  });

  it('guards switch mode against English natural-language traps while preserving H3C/Cisco/abbrev CLI', () => {
    const switchCli = [
      'dis cu',
      'dis int br',
      'dis acl all',
      'dis ?',
      'show ip ?',
      'show cdp neighbors detail',
      'show lldp neighbors',
      'show interfaces GigabitEthernet0/1 counters errors',
      'rule per tcp source 10.29.13.229 0 destination 172.0.3.24 0 destination-port range 1433 1434',
      'port trunk permit vlan all',
      'switchport trunk allowed vlan add 10,20,30',
      'description 核心机房-财务上联口',
      'int g1/0/1',
      'sw mo tr',
      'un shut',
      'conf t',
      'do sh run',
      'clear arp-cache',
    ];
    for (const cmd of switchCli) {
      expect(isAiIntent(cmd, 'ssh', true), `Expected Switch CLI for: ${cmd}`).toBe(false);
    }

    const switchNl = [
      'clear arp cache on both switches',
      'ip phones cannot register',
      'show me all vlans on trunk port',
      'display current memory usage',
      'display all down interfaces',
      'show open ports',
      'disable spanning tree on access port',
      'enable ssh on this switch',
      'reset interface counters on port 1',
      'configure vlan 100 on port 1 to 24',
      'save config and reboot switch tonight',
      'shutdown unused access ports',
      'remove vlan 50 from trunk',
      'ospf neighbors are not forming',
      'acl 3201 is blocking sql server port 1433',
      'delete old firmware image from flash',
      '帮我看下核心交换机端口状态',
    ];
    for (const q of switchNl) {
      expect(isAiIntent(q, 'ssh', true), `Expected Switch AI for: ${q}`).toBe(true);
    }
  });

  it('handles industrial SCPI/AT/G-code commands and SQL/Redis/Mongo REPL contexts cleanly', () => {
    for (const inst of ['*IDN?', ':MEAS:VOLT:DC?', 'SYST:ERR?', 'AT+CSQ', 'AT+COPS?', 'G01 X10 Y20 F500', 'candump can0']) {
      expect(isAiIntent(inst, 'ssh', false), `Expected Instrument CLI for: ${inst}`).toBe(false);
    }
    expect(isAiIntent('SELECT * FROM users LIMIT 10;', 'ssh', false, 'sql')).toBe(false);
    expect(isAiIntent('SHOW TABLES;', 'ssh', false, 'sql')).toBe(false);
    expect(isAiIntent('show me slow queries', 'ssh', false, 'sql')).toBe(true);
    expect(isAiIntent('HGETALL user:1001', 'ssh', false, 'redis')).toBe(false);
    expect(isAiIntent('find all keys starting with cache', 'ssh', false, 'redis')).toBe(true);
    expect(isAiIntent('db.users.find({active: true})', 'ssh', false, 'mongo')).toBe(false);
  });
});
