import sys
import json
import subprocess
import cv2
import numpy as np

# Kişi maskesi. Model 192x192 kare girdiyle eğitildi; dikey bir kareyi ezerek
# vermek saçı ve kafanın bir yanını kaybettiriyordu. Bu yüzden kare iki şekilde
# sorulur ve sonuçlar birleştirilir: en-boy oranı korunarak kareye oturtulmuş
# tam görüntü ve çerçeve boyunca kayan kare pencereler. Kaba çıktı kareyi
# kılavuz alan bir süzgeçle gerçek kenarlara oturtulur, sonra Subtle'ın Apple
# Vision hattındaki adımlar uygulanır: yumuşak eşik rampası, kareler arası
# yumuşatma (hızlı harekette atlanır) ve 1 piksel daraltma.
source, model, ffmpeg, target = sys.argv[1:]
cv2.setNumThreads(4)
net = cv2.dnn.readNetFromONNX(model)
video = cv2.VideoCapture(source)
fps = video.get(cv2.CAP_PROP_FPS)
width = int(video.get(cv2.CAP_PROP_FRAME_WIDTH))
height = int(video.get(cv2.CAP_PROP_FRAME_HEIGHT))
if not video.isOpened() or not fps > 0 or width < 2 or height < 2:
    raise RuntimeError("Mask source is not readable")
guided = getattr(cv2, "ximgproc", None)
radius = max(4, round(min(width, height) / 45))
kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))

def infer(image):
    net.setInput(cv2.dnn.blobFromImage(image, 1/127.5, (192,192), (127.5,)*3, swapRB=True))
    result = net.forward()[0]
    return np.clip((result[1] - result[0]) * .85 + .5, 0, 1).astype(np.float32)

def padded(frame):
    # Kenarlar son piksel tekrarlanarak doldurulur; bulanık dolgu kare başına çok pahalıydı.
    side = max(width, height)
    x, y = (side - width) // 2, (side - height) // 2
    small = cv2.resize(frame, (max(1, round(width * 192 / side)), max(1, round(height * 192 / side))), interpolation=cv2.INTER_AREA)
    px, py = (192 - small.shape[1]) // 2, (192 - small.shape[0]) // 2
    canvas = cv2.copyMakeBorder(small, py, 192 - small.shape[0] - py, px, 192 - small.shape[1] - px, cv2.BORDER_REPLICATE)
    return cv2.resize(infer(canvas), (side, side))[y:y+height, x:x+width]

def windows(frame):
    short, long = min(width, height), max(width, height)
    if long <= short * 1.15:
        return cv2.resize(infer(frame), (width, height))
    steps = int(np.ceil((long - short) / (short * .5))) + 1
    ramp = np.minimum(np.arange(short) + 1, np.arange(short)[::-1] + 1).astype(np.float32)
    total = np.zeros((height, width), np.float32)
    weight = np.zeros((height, width), np.float32)
    for step in range(steps):
        start = round(step * (long - short) / (steps - 1))
        if height >= width:
            part = cv2.resize(infer(frame[start:start+short]), (short, short))
            total[start:start+short] += part * ramp[:, None]
            weight[start:start+short] += ramp[:, None]
        else:
            part = cv2.resize(infer(frame[:, start:start+short]), (short, short))
            total[:, start:start+short] += part * ramp[None, :]
            weight[:, start:start+short] += ramp[None, :]
    return total / weight

encoder = subprocess.Popen([ffmpeg, "-v", "error", "-y", "-f", "rawvideo",
    "-pix_fmt", "gray", "-s", f"{width}x{height}", "-r", str(fps), "-i", "-",
    "-c:v", "ffv1", target], stdin=subprocess.PIPE)
count = 0
samples = []
previous = None
try:
    while True:
        ok, frame = video.read()
        if not ok:
            break
        coarse = np.maximum(padded(frame), windows(frame))
        if count % max(1, round(fps / 5)) == 0:
            # Match Subtle's 24 horizontal subject bands.
            low = cv2.resize(coarse, (192, 192), interpolation=cv2.INTER_AREA)
            bands = (low.reshape(24, 8, 192) > .59).mean(axis=(1, 2)).round(3).tolist()
            samples.append({"ms": round(count * 1000 / fps), "bands": bands})
        alpha = coarse
        if guided is not None:
            guide = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY).astype(np.float32) / 255
            alpha = guided.guidedFilter(guide, alpha, radius, 1e-3)
        # Smoothstep between 0.25 and 0.75: firm interior, soft but narrow edge.
        alpha = np.clip((alpha - .25) / .5, 0, 1)
        alpha = alpha * alpha * (3 - 2 * alpha)
        if previous is not None and float(np.abs(alpha - previous).mean()) < .04:
            alpha = .65 * alpha + .35 * previous
        previous = alpha
        mask = cv2.erode(np.uint8(alpha * 255 + .5), kernel)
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
