FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS node

FROM ruby:4.0-trixie@sha256:d5115d88dd8b35eaea515d02f12c29aba5d2c4db287016914201b2f008a76476 AS build

ENV APP_HOME=/rails \
    BUNDLE_DEPLOYMENT=1 \
    BUNDLE_PATH=/usr/local/bundle \
    BUNDLE_WITHOUT=development:test \
    RAILS_ENV=production

COPY --from=node /usr/local/ /usr/local/

RUN apt-get update \
  && apt-get install --no-install-recommends -y build-essential ca-certificates libpq-dev libsqlite3-dev \
  && rm -rf /var/lib/apt/lists/*

WORKDIR ${APP_HOME}

COPY apps/web/Gemfile apps/web/Gemfile.lock ./apps/web/
RUN cd apps/web && bundle install --jobs 4 --retry 3 \
  && rm -rf /root/.bundle/cache /usr/local/bundle/cache

COPY package.json package-lock.json ./
COPY packages/ ./packages/
RUN npm ci && npm run build:packages

COPY apps/web/ ./apps/web/

# Propshaft and Tailwind assets are compiled in the builder. Dummy values let
# Rails load production configuration without contacting PostgreSQL.
RUN SECRET_KEY_BASE=dummy-secret-for-image-build \
    DATABASE_URL=postgresql://build:build@127.0.0.1:5432/elef \
    sh -c 'cd apps/web && bundle exec rails tailwindcss:build && bundle exec rails assets:precompile'

FROM ruby:4.0-slim-trixie@sha256:ccc3afdcf3fdf474e7faea6b82ee071e5744c1c045bbf126cc9ecd407f8ce0df AS runtime

ENV APP_HOME=/rails \
    BUNDLE_DEPLOYMENT=1 \
    BUNDLE_PATH=/usr/local/bundle \
    BUNDLE_WITHOUT=development:test \
    RAILS_ENV=production

RUN apt-get update \
  && apt-get install --no-install-recommends -y ca-certificates curl libpq5 libsqlite3-0 libstdc++6 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR ${APP_HOME}

COPY --from=build /usr/local/bundle/ /usr/local/bundle/
COPY --from=build /rails/apps/web/ /rails/apps/web/
COPY --from=build /rails/packages/work-model/dist/ /rails/packages/work-model/dist/
COPY --from=build /rails/packages/renderer/dist/ /rails/packages/renderer/dist/
COPY --from=build /rails/packages/client/dist/ /rails/packages/client/dist/
COPY --from=build /rails/packages/editor-runtime/dist/ /rails/packages/editor-runtime/dist/

RUN groupadd --system --gid 10001 elef \
  && useradd --system --uid 10001 --gid 10001 --home-dir ${APP_HOME} --shell /usr/sbin/nologin elef \
  && mkdir -p ${APP_HOME}/apps/web/log ${APP_HOME}/apps/web/storage ${APP_HOME}/apps/web/tmp/pids ${APP_HOME}/apps/web/tmp/cache \
  && chown -R elef:elef ${APP_HOME}/apps/web/log ${APP_HOME}/apps/web/storage ${APP_HOME}/apps/web/tmp

USER elef

WORKDIR ${APP_HOME}/apps/web

EXPOSE 3000

CMD ["bin/rails", "server", "-b", "0.0.0.0", "-p", "3000"]
