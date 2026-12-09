const path = require('path');
const HtmlWebpackPlugin = require('html-webpack-plugin');

module.exports = {
  mode: 'development',
  entry: './src/index.js',
  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: 'bundle.js',
    clean: true,
    // Relative, so the emitted index.html works when Electron loads it over
    // file:// as well as when the dev server serves it over HTTP. An absolute
    // '/' makes the script resolve to the filesystem root under loadFile(),
    // which silently renders a blank window.
    publicPath: './'
  },
  module: {
    rules: [
      {
        test: /\.(js|jsx)$/,
        exclude: /node_modules/,
        use: {
          loader: 'babel-loader',
          options: {
            presets: ['@babel/preset-env', '@babel/preset-react']
          }
        }
      },
      {
        test: /\.css$/,
        use: ['style-loader', 'css-loader']
      }
    ]
  },
  plugins: [
    new HtmlWebpackPlugin({
      template: './src/index.html',
      inject: 'body',
      favicon: './assets/icon.png'
    })
  ],
  resolve: {
    extensions: ['.js', '.jsx']
  },
  performance: {
    // Webpack's default 244 KiB budget is aimed at bundles fetched over a
    // network. SiddTify loads from disk inside Electron, so the warning would
    // only add noise to the build output.
    maxAssetSize: 512000,
    maxEntrypointSize: 512000
  },
  devServer: {
    static: {
      directory: path.join(__dirname, 'dist'),
      publicPath: '/'
    },
    compress: true,
    port: 3000,
    hot: true,
    historyApiFallback: true,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
      'Access-Control-Allow-Headers': 'X-Requested-With, content-type, Authorization'
    },
    client: {
      overlay: {
        errors: true,
        warnings: false
      }
    }
  }
};