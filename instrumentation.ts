export const register = async (): Promise<void> => {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const [{ readSelfHostedConfig }, { getSelfHostedRuntime, startSelfHostedRuntime }] = await Promise.all([
      import('./lib/self-hosted/config'),
      import('./lib/self-hosted/runtime'),
    ]);

    const alreadyStarted = getSelfHostedRuntime() !== null;
    const runtime = startSelfHostedRuntime(readSelfHostedConfig(process.env));
    if (!runtime || alreadyStarted) return;

    if (runtime.storeError !== null) {
      console.error(
        'NaviSpot self-hosted mode could not open its data folder; sync is not running. Check that the data folder is writable.',
      );
      return;
    }

    console.log('NaviSpot self-hosted mode started');
  }
};
