export const register = async (): Promise<void> => {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const [{ readSelfHostedConfig }, { getSelfHostedRuntime, startSelfHostedRuntime }] = await Promise.all([
      import('./lib/self-hosted/config'),
      import('./lib/self-hosted/runtime'),
    ]);

    const alreadyStarted = getSelfHostedRuntime() !== null;
    if (startSelfHostedRuntime(readSelfHostedConfig(process.env)) && !alreadyStarted) {
      console.log('NaviSpot self-hosted mode started');
    }
  }
};
