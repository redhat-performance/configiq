const path = require('path');
const webpack = require('webpack');

// One bundle serves every deployment: the site it frames is read at run time
// from `site.json` beside the bundle, so nothing here names a URL.
module.exports = {
  context: __dirname,
  entry: {},
  output: {
    path: path.resolve(__dirname, 'dist'),
    // The dashboard fetches `remoteEntry.js` by the name the registration gives
    // it, so that file keeps a fixed name. Everything it points at is named for
    // its contents: the dashboard caches `/_mf` assets, and a numbered filename
    // would let a browser pair a new remote entry with a cached old chunk.
    filename: '[name].[contenthash].js',
    chunkFilename: '[name].[contenthash].js',
    publicPath: 'auto',
    clean: true,
  },
  optimization: {
    // A chunk with no explicit name — the exposed `./extensions` module — takes
    // its filename from its id. Named ids keep that readable; module ids stay
    // deterministic, so the bundle does not carry every module's path.
    chunkIds: 'named',
    splitChunks: {
      cacheGroups: {
        // One named chunk per dependency group, so the served files can be
        // read: `vendor` is zod, pulled in by the shared embed protocol.
        vendor: {
          test: /[\\/]node_modules[\\/]/,
          name: 'vendor',
          chunks: 'all',
        },
      },
    },
  },
  // `shared/embed-protocol` imports zod, and it lives outside this directory,
  // so name this package's modules explicitly: the bundle then builds from the
  // dependencies declared here rather than whatever the repository root has.
  resolve: {
    modules: [path.resolve(__dirname, 'node_modules'), 'node_modules'],
    extensions: ['.tsx', '.ts', '.js'],
  },
  module: { rules: [{
    test: /\.tsx?$/, exclude: /node_modules/,
    use: { loader: 'ts-loader', options: {
      transpileOnly: true,
      compilerOptions: { noEmit: false, jsx: 'react', module: 'esnext', moduleResolution: 'bundler' },
    } },
  }] },
  plugins: [
    // The version the framed page reports. `plugin/package.json` is bumped with
    // the chart's `appVersion` at release; this reads the bundle side.
    new webpack.DefinePlugin({
      __PLUGIN_VERSION__: JSON.stringify(require('./package.json').version),
    }),
    new webpack.container.ModuleFederationPlugin({
      name: 'configiq', filename: 'remoteEntry.js',
      exposes: { './extensions': './extensions.ts' },
      shared: {
        react: { singleton: true, requiredVersion: '^18', import: false },
        'react-dom': { singleton: true, requiredVersion: '^18', import: false },
        '@patternfly/react-core': { singleton: true, requiredVersion: '^6', import: false },
      },
    }),
  ],
};
