# CPU-only extraction job for Azure Container Apps. Build from extraction-host/.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 OCR_DEVICE=cpu HF_HOME=/opt/models/hf

WORKDIR /app
COPY requirements-job.txt .
RUN pip install --no-cache-dir -r requirements-job.txt
# rapidocr 3.9.2 pulls the desktop opencv-python, whose cv2 fails to import without these.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgl1 libglib2.0-0t64 libsm6 libice6 libx11-6 libxext6 libxcb1 \
 && rm -rf /var/lib/apt/lists/*

COPY extract_core.py job.py ./
COPY fixtures/scan.pdf /tmp/warm.pdf
COPY fixtures/scan.png /tmp/warm.png
# One scan and one image conversion pull every model the pipelines load, so the job needs no
# model download at run time. The floor, half of what each fixture gives, fails a build with no OCR.
RUN python -c "import extract_core as c; v = c.build_converter(); \
n = [c.real_chars(v.convert(f).document.export_to_markdown()) for f in ('/tmp/warm.pdf', '/tmp/warm.png')]; \
print('warm-up real chars, scan.pdf and scan.png:', n); \
assert min(n) >= 53, 'no working OCR engine: too few real chars from the scan fixtures'; \
c.build_converter(force_ocr=True).convert('/tmp/warm.pdf')" \
 && rm /tmp/warm.pdf /tmp/warm.png \
 && chmod -R a+rX /opt/models "$(python -c 'import rapidocr, os; print(os.path.dirname(rapidocr.__file__))')"
ENV HF_HUB_OFFLINE=1

USER 1000
CMD ["python", "job.py"]
