# Map build job for Azure Container Apps. Build from map-build/; the default target runs the tests,
# `--target runtime` is the image the job runs.
# Both FROM lines name the base image literally, because Dependabot does not read ARG substitutions.

# tippecanoe ships no binaries, so it is built from a tag whose commit is checked.
FROM ghcr.io/osgeo/gdal:ubuntu-small-3.13.4@sha256:8e046b5a136714258d371e3b6b56a231832654ed05bf101a116d92db1effa1bf AS tippecanoe
ARG TIPPECANOE_TAG=2.79.0
ARG TIPPECANOE_COMMIT=68ab8dcc229f95b8b25877697d5e8d66783af503
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential git ca-certificates libsqlite3-dev zlib1g-dev \
 && git clone --depth 1 --branch "$TIPPECANOE_TAG" https://github.com/felt/tippecanoe.git /src \
 && test "$(git -C /src rev-parse HEAD)" = "$TIPPECANOE_COMMIT" \
 && make -C /src -j"$(nproc)" \
 && make -C /src install PREFIX=/opt/tippecanoe

FROM ghcr.io/osgeo/gdal:ubuntu-small-3.13.4@sha256:8e046b5a136714258d371e3b6b56a231832654ed05bf101a116d92db1effa1bf AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PATH=/opt/venv/bin:$PATH
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3-venv \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/venv
COPY requirements.txt /app/
RUN pip install --no-cache-dir -r /app/requirements.txt
COPY --from=tippecanoe /opt/tippecanoe/bin/ /usr/local/bin/
WORKDIR /app
COPY build.py geometry.py imports.py job.py specs.py ./
USER 1000
CMD ["python", "job.py"]

FROM runtime AS test
USER root
COPY requirements-test.txt ./
RUN pip install --no-cache-dir -r requirements-test.txt
COPY tests/ tests/
USER 1000
RUN python -m pytest -q -p no:cacheprovider tests
