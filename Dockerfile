# AI 图层工作台 · Docker 版（浏览器访问 http://localhost:8766）
#
# 镜像内容 = 与桌面版同源的网页工作台（prepare 后的 index.html + 本地 vendor 库）
#            + 本机授权与模型代理 auth_service.py（仅用 Python 标准库）。
# 访问方式与本地网页版一致：浏览器打开 http://localhost:8766/ ，配置保存在该浏览器的 localStorage。
#
# 构建:   docker build -t aiphotoediting:0.1.0 .
# 运行:   docker run --rm -p 127.0.0.1:8766:8766 aiphotoediting:0.1.0
# 仓库 CI 会构建并推送到 GHCR: ghcr.io/weimenet/aiphotoediting:latest

# ── 前端准备：复用 desktop/prepare.js，把原型整理成 app/（CDN → 本地 vendor）
FROM node:22-bookworm-slim AS frontend
WORKDIR /src
COPY prototype-v1 ./prototype-v1
COPY desktop ./desktop
RUN cd desktop && node prepare.js

# ── 运行时
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONUTF8=1 \
    AIPHOTO_HOST=0.0.0.0 \
    AIPHOTO_PORT=8766
WORKDIR /app
COPY --from=frontend /src/desktop/app/. /app/
COPY prototype-v1/auth_service.py /app/auth_service.py
RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin aiphoto
USER aiphoto
EXPOSE 8766
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8766/favicon.ico', timeout=3); print('ok')"
ENTRYPOINT ["python", "-u", "/app/auth_service.py", "--no-browser"]
