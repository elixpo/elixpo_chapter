const VALUE_FLAGS = {
  '--scene': 'scene',
  '--remote': 'remote',
  '--workspace': 'workspace',
  '--marketplace-url': 'marketplaceUrl',
};

/**
 * Parse CLI flags and environment defaults for the LixSketch MCP stdio server.
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 */
export function parseArguments(argv, env = process.env) {
  const options = {
    scene: env.LIXSKETCH_SCENE_FILE || './lixsketch-mcp.lixjson',
    remote: env.LIXSKETCH_REMOTE_URL || '',
    workspace: env.LIXSKETCH_WORKSPACE_ID || '',
    marketplaceUrl: env.LIXSKETCH_MARKETPLACE_URL || 'https://sketch.elixpo.com',
  };

  if (argv.includes('--help') || argv.includes('-h')) {
    return { ...options, help: true };
  }

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const optionKey = VALUE_FLAGS[argument];
    if (optionKey) {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`${argument} requires a value`);
      }
      options[optionKey] = value;
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }

  if (!options.scene) throw new Error('--scene requires a file path');
  if (options.remote && !options.workspace) throw new Error('--remote requires --workspace or LIXSKETCH_WORKSPACE_ID');
  return options;
}
