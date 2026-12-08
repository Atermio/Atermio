import type React from 'react';
import type { SessionType } from '../../types';

export type SessionConfigSection = 'basic' | 'tunnel' | 'terminal' | 'display' | 'advanced';

export interface ProtocolCardMeta {
  group: 'terminal' | 'graphical';
  type: SessionType;
  label: string;
  desc: string;
  badge: string;
  icon: React.ComponentType<{ className?: string }>;
  accent: string;
}

export interface SectionNavItem {
  id: SessionConfigSection;
  label: string;
  desc: string;
  icon: React.ComponentType<{ className?: string }>;
  hasCustomConfig: boolean;
}
