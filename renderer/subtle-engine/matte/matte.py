import sys
import json
import subprocess
import cv2
import numpy as np

source, model, ffmpeg, target = sys.argv[1:]
cv2.setNumThreads(2)
net = cv2.dnn.readNetFromONNX(model)
video = cv2.VideoCapture(source)
fps = video.get(cv2.CAP_PROP_FPS)
if not video.isOpened() or not fps > 0:
    raise RuntimeError("Mask source is not readable")
encoder = subprocess.Popen([ffmpeg, "-v", "error", "-y", "-f", "rawvideo",
    "-pix_fmt", "gray", "-s", "192x192", "-r", str(fps), "-i", "-",
    "-c:v", "ffv1", target], stdin=subprocess.PIPE)
count = 0
samples = []
try:
    while True:
        ok, frame = video.read()
        if not ok:
            break
        net.setInput(cv2.dnn.blobFromImage(frame, 1/127.5, (192,192), (127.5,)*3, swapRB=True))
        result = net.forward()[0]
        confidence = result[1] - result[0]
        opacity = np.clip(confidence * .85 + .5, 0, 1)
        mask = cv2.GaussianBlur(np.uint8(opacity*255), (3,3), .55)
        if count % max(1, round(fps / 5)) == 0:
            # Match Subtle's 24 horizontal subject bands.
            bands = (mask.reshape(24, 8, 192) > 150).mean(axis=(1, 2)).round(3).tolist()
            samples.append({"ms": round(count * 1000 / fps), "bands": bands})
        encoder.stdin.write(mask.tobytes())
        count += 1
finally:
    video.release()
    encoder.stdin.close()
    code = encoder.wait()
if code or not count:
    raise RuntimeError("No mask frames produced")
with open(target + ".json", "w", encoding="utf8") as output:
    json.dump(samples, output)
print(count)
