// Минимальная проверка, которая ловит главный класс ошибок этого проекта:
// обращение к несуществующей переменной (вроде setPoll вне init()).
// Браузерные скрипты грузятся отдельными <script defer>, поэтому их общие
// хелперы из common.js объявлены здесь как глобалы.
import globals from 'globals';

export default [
  { ignores: ['node_modules/**', 'data/**', 'dist/**', 'coverage/**', '.deploy-backup/**', '.review/**', 'tools/ngrok/**', 'tools/ffmpeg/**'] },
  {
    files: ['public/js/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: {
        ...globals.browser,
        $: 'readonly',
        esc: 'readonly',
        api: 'readonly',
        toast: 'readonly',
        redirectToLogin: 'readonly',
        getCookie: 'readonly',
        setCookie: 'readonly',
        eraseCookie: 'readonly',
        ApiError: 'readonly',
        initNickSearch: 'readonly',
        // YouTube IFrame API загружается отдельным скриптом в player.html.
        YT: 'readonly'
      }
    },
    rules: { 'no-undef': 'error' }
  },
  {
    files: ['server.js', 'lib/**/*.{js,cjs}', 'tests/**/*.js', 'tools/**/*.{js,cjs}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: globals.node
    },
    rules: { 'no-undef': 'error' }
  }
];
