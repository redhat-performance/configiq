const path = require('path');
const webpack = require('webpack');

const configured = process.env.CONFIGIQ_URL;
if (!configured) {
  throw new Error('CONFIGIQ_URL is required: one bundle frames one exact ConfigIQ origin.');
}
const url = new URL(configured);
if (url.protocol !== 'https:' || url.origin !== configured) {
  throw new Error('CONFIGIQ_URL must be an exact HTTPS origin.');
}

module.exports = {
  context: __dirname,
  entry: {},
  output: { path: path.resolve(__dirname, 'dist'), publicPath: 'auto', clean: true },
  resolve: { extensions: ['.tsx', '.ts', '.js'] },
  module: { rules: [{
    test: /\.tsx?$/, exclude: /node_modules/,
    use: { loader: 'ts-loader', options: {
      transpileOnly: true,
      compilerOptions: { noEmit: false, jsx: 'react', module: 'esnext', moduleResolution: 'bundler' },
    } },
  }] },
  plugins: [
    new webpack.DefinePlugin({ CONFIGIQ_URL: JSON.stringify(url.origin) }),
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
