# Test-only GitHub API and git smart-HTTP double for the release-matrix
# framework fixture lane (issue #548). The lane aliases api.github.com and
# github.com to this service on its private gitdeploy network, signs its
# certificate with the lane CA, and bakes one repository per framework
# fixture so the git-runner can clone the exact commit the plane enqueued.
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498

RUN apk add --no-cache git

WORKDIR /app
COPY .github/fixture-github/server.mjs ./server.mjs
COPY packages/app-build/test/fixtures/apps /fixtures/apps

RUN set -eu; \
    git config --global user.email "fixture-github@example.test"; \
    git config --global user.name "Fixture GitHub"; \
    mkdir -p /srv/repos; \
    for source in /fixtures/apps/*/; do \
      name="$(basename "$source")"; \
      repo="/srv/repos/fixture-$name"; \
      cp -a "$source" "$repo"; \
      git -C "$repo" init -q -b main; \
      git -C "$repo" config uploadpack.allowAnySHA1InWant true; \
      git -C "$repo" add -A; \
      git -C "$repo" commit -q -m "fixture $name"; \
    done; \
    rm -rf /fixtures

ENV FIXTURE_GITHUB_REPOS_ROOT=/srv/repos
EXPOSE 443

HEALTHCHECK --interval=5s --timeout=3s --retries=12 \
  CMD node -e "require('https').get({host:'127.0.0.1',port:443,path:'/healthz',rejectUnauthorized:false},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "/app/server.mjs"]
