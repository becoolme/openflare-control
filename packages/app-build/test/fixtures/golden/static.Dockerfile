# syntax=docker/dockerfile:1

FROM nginxinc/nginx-unprivileged:1.27-alpine AS runtime
ENV PORT=8080
COPY . /usr/share/nginx/html/
RUN mkdir -p /etc/nginx/templates && printf '%s\n' \
  'server {' \
  '    listen 0.0.0.0:${PORT};' \
  '    server_name _;' \
  '    root /usr/share/nginx/html;' \
  '    index index.html;' \
  '    location / {' \
  '        try_files $uri $uri/ /index.html;' \
  '    }' \
  '}' \
  > /etc/nginx/templates/default.conf.template
USER 101
EXPOSE 8080
