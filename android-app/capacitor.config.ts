import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
    appId: 'dev.yohan.ezbookkeeping',
    appName: 'ezBookkeeping',
    webDir: 'www',
    server: {
        androidScheme: 'https'
    },
    android: {
        allowMixedContent: false
    }
};

export default config;
