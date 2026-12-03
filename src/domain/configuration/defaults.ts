import type { UglinkConfig } from './model';

export function defaultConfig(): UglinkConfig {
  return {
    $schema: './config/uglink.config.schema.json',
    version: 2,
    uglink: {
      id: '',
      username: '',
      loginThrottleMinutes: 5,
      ticketReuseMinutes: 30
    },
    services: []
  };
}
