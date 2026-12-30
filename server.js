// Vstopna točka zalednega sistema: naloži aplikacijo in zažene strežnik.
const app = require('./src/app');
const logger = require('./src/logger');
const { podaljsajSpored } = require('./src/spored');

const DAN_MS = 24 * 60 * 60 * 1000;

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
    logger.info({ port: PORT }, 'Strežnik deluje');
});

// Samodejno podaljševanje sporeda (glej src/spored.js): ob zagonu in nato enkrat
// na dan. Napaka se samo zabeleži, strežnik teče naprej.
if (process.env.AUTO_SPORED === '1') {
    const osveziSpored = () =>
        podaljsajSpored().catch((err) => logger.error({ err }, 'Spored ni bil podaljšan'));

    osveziSpored();
    setInterval(osveziSpored, DAN_MS);
}
