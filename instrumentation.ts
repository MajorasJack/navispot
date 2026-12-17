export const register = async (): Promise<void> => {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;

  const { readSelfHostedConfig } = await import('./lib/self-hosted/config');
  const config = readSelfHostedConfig(process.env);

  if (!config.enabled) {
    if (config.problem) console.warn(`NaviSpot self-hosted mode is off: ${config.problem}`);
    return;
  }

  const { getSelfHostedRuntime, startSelfHostedRuntime } = await import('./lib/self-hosted/runtime');

  const alreadyStarted = getSelfHostedRuntime() !== null;
  const runtime = startSelfHostedRuntime(config);
  if (!runtime || alreadyStarted) return;

  if (runtime.storeError !== null) {
    console.error(
      'NaviSpot self-hosted mode could not open its data folder; sync is not running. Check that the data folder is writable.',
    );
    return;
  }

  console.log('NaviSpot self-hosted mode started');
};
